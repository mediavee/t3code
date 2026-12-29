#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <jpeglib.h>

#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>
#ifdef HAVE_XSHM
#include <sys/ipc.h>
#include <sys/shm.h>
#include <X11/extensions/XShm.h>
#endif

#define PACKET_JSON 0x01
#define PACKET_FRAME 0x02
#define PACKET_CAPTURE 0x03

static pthread_mutex_t g_stdout_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_x11_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_capture_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_stream_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_stream_cond;
static bool g_stream_cond_ready = false;

static Display *g_display = NULL;
static int g_screen = 0;
static pid_t g_xvfb_pid = -1;
static bool g_virtual_mode = false;
static char g_virtual_display[32] = {0};
static volatile sig_atomic_t g_exiting = 0;
static volatile int g_last_x11_error = 0;

static bool g_stream_running = false;
static bool g_stream_activity = false;
static pthread_t g_stream_thread;
static bool g_stream_thread_started = false;
static int g_stream_max_w = 1280;
static int g_stream_max_h = 800;
static int g_stream_quality = 60;
static int g_stream_fps = 15;

#ifdef HAVE_XSHM
static struct {
  bool checked;
  bool supported;
  bool attached;
  XImage *img;
  XShmSegmentInfo shminfo;
  int width;
  int height;
} g_shm = {0};
#endif

static int x11_error_handler(Display *display, XErrorEvent *event) {
  (void)display;
  g_last_x11_error = event ? event->error_code : 1;
  return 0;
}

static void cleanup_xvfb(void) {
  if (g_xvfb_pid > 0) {
    kill(g_xvfb_pid, SIGTERM);
    int status = 0;
    for (int i = 0; i < 20; i++) {
      if (waitpid(g_xvfb_pid, &status, WNOHANG) != 0) break;
      struct timespec ts = {0, 50 * 1000 * 1000};
      nanosleep(&ts, NULL);
    }
    kill(g_xvfb_pid, SIGKILL);
    waitpid(g_xvfb_pid, &status, 0);
    g_xvfb_pid = -1;
  }
}

static void handle_signal(int sig) {
  (void)sig;
  g_exiting = 1;
}

static bool write_all(int fd, const uint8_t *buf, size_t len) {
  size_t written = 0;
  while (written < len) {
    ssize_t n = write(fd, buf + written, len - written);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (n == 0) return false;
    written += (size_t)n;
  }
  return true;
}

static void write_packet_parts(
    uint8_t type,
    const uint8_t *prefix,
    size_t prefix_len,
    const uint8_t *payload,
    size_t payload_len
) {
  uint8_t header[5];
  header[0] = type;
  uint32_t be_len = htonl((uint32_t)(prefix_len + payload_len));
  memcpy(header + 1, &be_len, 4);
  pthread_mutex_lock(&g_stdout_lock);
  write_all(STDOUT_FILENO, header, 5);
  if (prefix_len > 0) write_all(STDOUT_FILENO, prefix, prefix_len);
  if (payload_len > 0) write_all(STDOUT_FILENO, payload, payload_len);
  pthread_mutex_unlock(&g_stdout_lock);
}

static void write_json_str(const char *json) {
  write_packet_parts(PACKET_JSON, NULL, 0, (const uint8_t *)json, strlen(json));
}

static void write_frame_packet(
    uint32_t pixel_w,
    uint32_t pixel_h,
    uint32_t logical_w,
    uint32_t logical_h,
    const uint8_t *jpeg,
    size_t jpeg_len
) {
  uint32_t vals[4] = {
      htonl(pixel_w),
      htonl(pixel_h),
      htonl(logical_w),
      htonl(logical_h),
  };
  write_packet_parts(PACKET_FRAME, (const uint8_t *)vals, sizeof(vals), jpeg, jpeg_len);
}

static void write_capture_packet(
    uint32_t req_id,
    uint32_t pixel_w,
    uint32_t pixel_h,
    uint32_t logical_w,
    uint32_t logical_h,
    const uint8_t *jpeg,
    size_t jpeg_len
) {
  uint32_t vals[5] = {
      htonl(req_id),
      htonl(pixel_w),
      htonl(pixel_h),
      htonl(logical_w),
      htonl(logical_h),
  };
  write_packet_parts(PACKET_CAPTURE, (const uint8_t *)vals, sizeof(vals), jpeg, jpeg_len);
}

static void json_escape(const char *src, char *dst, size_t dst_size) {
  size_t out = 0;
  for (size_t i = 0; src && src[i] && out + 6 < dst_size; i++) {
    unsigned char c = (unsigned char)src[i];
    if (c == '"' || c == '\\') {
      dst[out++] = '\\';
      dst[out++] = (char)c;
    } else if (c == '\n') {
      dst[out++] = '\\';
      dst[out++] = 'n';
    } else if (c == '\r') {
      dst[out++] = '\\';
      dst[out++] = 'r';
    } else if (c == '\t') {
      dst[out++] = '\\';
      dst[out++] = 't';
    } else if (c >= 0x20) {
      dst[out++] = (char)c;
    }
  }
  dst[out] = '\0';
}

static void send_ok(long id) {
  char buf[128];
  snprintf(buf, sizeof(buf), "{\"id\":%ld,\"ok\":true}", id);
  write_json_str(buf);
}

static void send_error(long id, const char *message) {
  char escaped[512];
  json_escape(message, escaped, sizeof(escaped));
  char buf[768];
  snprintf(buf, sizeof(buf), "{\"id\":%ld,\"ok\":false,\"error\":\"%s\"}", id, escaped);
  write_json_str(buf);
}

/* Minimal JSON field extractors for the flat driver command schema */
static const char *find_json_key(const char *json, const char *key) {
  char needle[96];
  snprintf(needle, sizeof(needle), "\"%s\"", key);
  const char *p = json;
  while ((p = strstr(p, needle)) != NULL) {
    const char *after = p + strlen(needle);
    while (*after == ' ' || *after == '\t') after++;
    if (*after == ':') {
      after++;
      while (*after == ' ' || *after == '\t') after++;
      return after;
    }
    p = after;
  }
  return NULL;
}

static bool json_get_long(const char *json, const char *key, long *out) {
  const char *p = find_json_key(json, key);
  if (!p) return false;
  char *end = NULL;
  long val = strtol(p, &end, 10);
  if (end == p) return false;
  *out = val;
  return true;
}

static bool json_get_double(const char *json, const char *key, double *out) {
  const char *p = find_json_key(json, key);
  if (!p) return false;
  char *end = NULL;
  double val = strtod(p, &end);
  if (end == p) return false;
  *out = val;
  return true;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t out_size) {
  const char *p = find_json_key(json, key);
  if (!p || *p != '"') return false;
  p++;
  size_t idx = 0;
  while (*p && *p != '"' && idx + 1 < out_size) {
    if (*p == '\\' && p[1]) {
      p++;
      switch (*p) {
        case 'n': out[idx++] = '\n'; break;
        case 'r': out[idx++] = '\r'; break;
        case 't': out[idx++] = '\t'; break;
        case '"': out[idx++] = '"'; break;
        case '\\': out[idx++] = '\\'; break;
        case '/': out[idx++] = '/'; break;
        case 'u': {
          if (isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2]) &&
              isxdigit((unsigned char)p[3]) && isxdigit((unsigned char)p[4])) {
            char hex[5] = {p[1], p[2], p[3], p[4], '\0'};
            unsigned int cp = (unsigned int)strtoul(hex, NULL, 16);
            p += 4;
            if (cp < 0x80) {
              out[idx++] = (char)cp;
            } else if (cp < 0x800 && idx + 2 < out_size) {
              out[idx++] = (char)(0xC0 | (cp >> 6));
              out[idx++] = (char)(0x80 | (cp & 0x3F));
            } else if (idx + 3 < out_size) {
              out[idx++] = (char)(0xE0 | (cp >> 12));
              out[idx++] = (char)(0x80 | ((cp >> 6) & 0x3F));
              out[idx++] = (char)(0x80 | (cp & 0x3F));
            }
          }
          break;
        }
        default: out[idx++] = *p; break;
      }
      p++;
    } else {
      out[idx++] = *p++;
    }
  }
  out[idx] = '\0';
  return true;
}

static bool json_has_modifier(const char *json, const char *mod) {
  const char *p = find_json_key(json, "modifiers");
  if (!p || *p != '[') return false;
  const char *end = strchr(p, ']');
  if (!end) return false;
  char needle[32];
  snprintf(needle, sizeof(needle), "\"%s\"", mod);
  const char *found = strstr(p, needle);
  return found != NULL && found < end;
}

#ifdef HAVE_XSHM
static void cleanup_shm_locked(void) {
  if (!g_shm.attached) return;
  if (g_display) {
    XShmDetach(g_display, &g_shm.shminfo);
    XSync(g_display, False);
  }
  if (g_shm.shminfo.shmaddr && g_shm.shminfo.shmaddr != (char *)-1) {
    shmdt(g_shm.shminfo.shmaddr);
  }
  if (g_shm.img) {
    XDestroyImage(g_shm.img);
  }
  memset(&g_shm.shminfo, 0, sizeof(g_shm.shminfo));
  g_shm.img = NULL;
  g_shm.attached = false;
  g_shm.width = 0;
  g_shm.height = 0;
}

static XImage *acquire_shm_image_locked(Window root, int src_w, int src_h) {
  if (!g_shm.checked) {
    g_shm.checked = true;
    g_shm.supported = XShmQueryExtension(g_display) ? true : false;
  }
  if (!g_shm.supported) return NULL;

  if (g_shm.attached && (g_shm.width != src_w || g_shm.height != src_h)) {
    cleanup_shm_locked();
  }

  if (!g_shm.attached) {
    XImage *img = XShmCreateImage(
        g_display,
        DefaultVisual(g_display, g_screen),
        (unsigned int)DefaultDepth(g_display, g_screen),
        ZPixmap,
        NULL,
        &g_shm.shminfo,
        (unsigned int)src_w,
        (unsigned int)src_h
    );
    if (!img) {
      g_shm.supported = false;
      return NULL;
    }
    int shmid = shmget(IPC_PRIVATE, (size_t)img->bytes_per_line * (size_t)img->height, IPC_CREAT | 0600);
    if (shmid < 0) {
      XDestroyImage(img);
      g_shm.supported = false;
      return NULL;
    }
    char *addr = (char *)shmat(shmid, 0, 0);
    if (addr == (char *)-1) {
      shmctl(shmid, IPC_RMID, 0);
      XDestroyImage(img);
      g_shm.supported = false;
      return NULL;
    }
    g_shm.shminfo.shmid = shmid;
    g_shm.shminfo.shmaddr = addr;
    g_shm.shminfo.readOnly = False;
    img->data = addr;
    g_last_x11_error = 0;
    Status attached = XShmAttach(g_display, &g_shm.shminfo);
    XSync(g_display, False);
    // Mark for immediate kernel reclamation once detached or if this process is killed.
    shmctl(shmid, IPC_RMID, 0);
    if (!attached || g_last_x11_error != 0) {
      shmdt(addr);
      XDestroyImage(img);
      g_shm.supported = false;
      return NULL;
    }
    g_shm.img = img;
    g_shm.attached = true;
    g_shm.width = src_w;
    g_shm.height = src_h;
  }

  g_last_x11_error = 0;
  if (!XShmGetImage(g_display, root, g_shm.img, 0, 0, AllPlanes) || g_last_x11_error != 0) {
    cleanup_shm_locked();
    return NULL;
  }
  return g_shm.img;
}
#endif

static bool capture_x11_jpeg(
    int max_w,
    int max_h,
    int quality,
    uint8_t **out_jpeg,
    size_t *out_len,
    int *out_pixel_w,
    int *out_pixel_h,
    int *out_logical_w,
    int *out_logical_h,
    bool check_hash,
    uint64_t *in_out_hash
) {
  pthread_mutex_lock(&g_capture_lock);
  pthread_mutex_lock(&g_x11_lock);
  if (!g_display) {
    pthread_mutex_unlock(&g_x11_lock);
    pthread_mutex_unlock(&g_capture_lock);
    return false;
  }
  Window root = RootWindow(g_display, g_screen);
  XWindowAttributes attrs;
  g_last_x11_error = 0;
  if (!XGetWindowAttributes(g_display, root, &attrs) || g_last_x11_error != 0) {
    pthread_mutex_unlock(&g_x11_lock);
    pthread_mutex_unlock(&g_capture_lock);
    return false;
  }
  int src_w = attrs.width;
  int src_h = attrs.height;
  bool using_shm = false;
  XImage *img = NULL;
#ifdef HAVE_XSHM
  img = acquire_shm_image_locked(root, src_w, src_h);
  if (img) using_shm = true;
#endif
  int x11_err = 0;
  if (!img) {
    g_last_x11_error = 0;
    img = XGetImage(
        g_display, root, 0, 0, (unsigned int)src_w, (unsigned int)src_h, AllPlanes, ZPixmap
    );
    x11_err = g_last_x11_error;
  }
  pthread_mutex_unlock(&g_x11_lock);

  if (!img || x11_err != 0) {
    if (img && !using_shm) XDestroyImage(img);
    pthread_mutex_unlock(&g_capture_lock);
    return false;
  }

  double scale_x = (max_w > 0 && src_w > max_w) ? (double)max_w / (double)src_w : 1.0;
  double scale_y = (max_h > 0 && src_h > max_h) ? (double)max_h / (double)src_h : 1.0;
  double scale = scale_x < scale_y ? scale_x : scale_y;
  int dst_w = (int)(src_w * scale);
  int dst_h = (int)(src_h * scale);
  if (dst_w < 2) dst_w = 2;
  if (dst_h < 2) dst_h = 2;

  int *sx_lut = (int *)malloc((size_t)dst_w * sizeof(int));
  if (!sx_lut) {
    if (!using_shm) XDestroyImage(img);
    pthread_mutex_unlock(&g_capture_lock);
    return false;
  }
  for (int x = 0; x < dst_w; x++) {
    int sx = (int)((int64_t)x * src_w / dst_w);
    sx_lut[x] = sx < src_w ? sx : src_w - 1;
  }

  bool fast_32bpp = (img->bits_per_pixel == 32 && img->byte_order == LSBFirst);
  unsigned long r_mask = img->red_mask;
  unsigned long g_mask = img->green_mask;
  unsigned long b_mask = img->blue_mask;
  int r_shift = 0, g_shift = 0, b_shift = 0;
  while (r_mask && !(r_mask & 1)) { r_mask >>= 1; r_shift++; }
  while (g_mask && !(g_mask & 1)) { g_mask >>= 1; g_shift++; }
  while (b_mask && !(b_mask & 1)) { b_mask >>= 1; b_shift++; }

  // Hash directly from the captured image before converting or encoding anything.
  if (in_out_hash != NULL) {
    uint64_t hash = 14695981039346656037ULL;
    hash ^= ((uint64_t)(uint32_t)dst_w << 32) | (uint32_t)dst_h;
    hash *= 1099511628211ULL;
    for (int y = 0; y < dst_h; y += 2) {
      int sy = (int)((int64_t)y * src_h / dst_h);
      if (sy >= src_h) sy = src_h - 1;
      if (fast_32bpp) {
        const uint32_t *row32 =
            (const uint32_t *)(img->data + (size_t)sy * (size_t)img->bytes_per_line);
        for (int x = 0; x < dst_w; x += 4) {
          hash ^= (uint64_t)row32[sx_lut[x]];
          hash *= 1099511628211ULL;
        }
      } else {
        for (int x = 0; x < dst_w; x += 4) {
          hash ^= (uint64_t)XGetPixel(img, sx_lut[x], sy);
          hash *= 1099511628211ULL;
        }
      }
    }
    if (check_hash && *in_out_hash == hash) {
      free(sx_lut);
      if (!using_shm) XDestroyImage(img);
      pthread_mutex_unlock(&g_capture_lock);
      *out_jpeg = NULL;
      *out_len = 0;
      return true;
    }
    *in_out_hash = hash;
  }

  uint8_t *scanline = (uint8_t *)malloc((size_t)dst_w * 3);
  if (!scanline) {
    free(sx_lut);
    if (!using_shm) XDestroyImage(img);
    pthread_mutex_unlock(&g_capture_lock);
    return false;
  }

  struct jpeg_compress_struct cinfo;
  struct jpeg_error_mgr jerr;
  cinfo.err = jpeg_std_error(&jerr);
  jpeg_create_compress(&cinfo);

  unsigned char *mem_buf = NULL;
  unsigned long mem_size = 0;
  jpeg_mem_dest(&cinfo, &mem_buf, &mem_size);

  cinfo.image_width = (JDIMENSION)dst_w;
  cinfo.image_height = (JDIMENSION)dst_h;
  cinfo.input_components = 3;
  cinfo.in_color_space = JCS_RGB;
  jpeg_set_defaults(&cinfo);
  jpeg_set_quality(&cinfo, quality < 20 ? 20 : (quality > 95 ? 95 : quality), TRUE);

  jpeg_start_compress(&cinfo, TRUE);
  for (int y = 0; y < dst_h; y++) {
    int sy = (int)((int64_t)y * src_h / dst_h);
    if (sy >= src_h) sy = src_h - 1;
    if (fast_32bpp) {
      const uint32_t *row32 =
          (const uint32_t *)(img->data + (size_t)sy * (size_t)img->bytes_per_line);
      for (int x = 0; x < dst_w; x++) {
        uint32_t pixel = row32[sx_lut[x]];
        scanline[x * 3 + 0] = (uint8_t)((pixel >> r_shift) & 0xFF);
        scanline[x * 3 + 1] = (uint8_t)((pixel >> g_shift) & 0xFF);
        scanline[x * 3 + 2] = (uint8_t)((pixel >> b_shift) & 0xFF);
      }
    } else {
      for (int x = 0; x < dst_w; x++) {
        unsigned long pixel = XGetPixel(img, sx_lut[x], sy);
        scanline[x * 3 + 0] = (uint8_t)((pixel >> r_shift) & 0xFF);
        scanline[x * 3 + 1] = (uint8_t)((pixel >> g_shift) & 0xFF);
        scanline[x * 3 + 2] = (uint8_t)((pixel >> b_shift) & 0xFF);
      }
    }
    JSAMPROW row_ptr = scanline;
    jpeg_write_scanlines(&cinfo, &row_ptr, 1);
  }
  jpeg_finish_compress(&cinfo);
  jpeg_destroy_compress(&cinfo);

  free(scanline);
  free(sx_lut);
  if (!using_shm) XDestroyImage(img);
  pthread_mutex_unlock(&g_capture_lock);

  *out_jpeg = mem_buf;
  *out_len = (size_t)mem_size;
  *out_pixel_w = dst_w;
  *out_pixel_h = dst_h;
  *out_logical_w = src_w;
  *out_logical_h = src_h;
  return true;
}

static void wake_stream_worker(void) {
  pthread_mutex_lock(&g_stream_lock);
  g_stream_activity = true;
  if (g_stream_cond_ready) {
    pthread_cond_signal(&g_stream_cond);
  }
  pthread_mutex_unlock(&g_stream_lock);
}

static void *stream_loop(void *arg) {
  (void)arg;
  uint64_t last_hash = 0;
  bool sent_first = false;
  int unchanged_streak = 0;
  while (!g_exiting) {
    pthread_mutex_lock(&g_stream_lock);
    bool running = g_stream_running;
    int max_w = g_stream_max_w;
    int max_h = g_stream_max_h;
    int quality = g_stream_quality;
    int fps = g_stream_fps;
    if (g_stream_activity) {
      g_stream_activity = false;
      unchanged_streak = 0;
    }
    pthread_mutex_unlock(&g_stream_lock);

    if (!running) break;

    uint8_t *jpeg = NULL;
    size_t jpeg_len = 0;
    int pw = 0, ph = 0, lw = 0, lh = 0;
    uint64_t hash = last_hash;
    if (capture_x11_jpeg(
            max_w, max_h, quality, &jpeg, &jpeg_len, &pw, &ph, &lw, &lh, sent_first, &hash
        )) {
      if (jpeg && jpeg_len > 0) {
        last_hash = hash;
        sent_first = true;
        unchanged_streak = 0;
        write_frame_packet((uint32_t)pw, (uint32_t)ph, (uint32_t)lw, (uint32_t)lh, jpeg, jpeg_len);
        free(jpeg);
      } else {
        unchanged_streak++;
      }
    }

    int base_ms = fps > 0 ? (1000 / fps) : 66;
    if (base_ms < 33) base_ms = 33;
    int wait_ms = base_ms;
    // Step down poll frequency when static; input commands wake the worker immediately.
    if (unchanged_streak >= 20) {
      if (wait_ms < 400) wait_ms = 400;
    } else if (unchanged_streak >= 8) {
      if (wait_ms < 150) wait_ms = 150;
    }

    pthread_mutex_lock(&g_stream_lock);
    if (g_stream_running && !g_exiting && !g_stream_activity) {
      if (g_stream_cond_ready) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        ts.tv_sec += wait_ms / 1000;
        ts.tv_nsec += (long)(wait_ms % 1000) * 1000000L;
        if (ts.tv_nsec >= 1000000000L) {
          ts.tv_sec += 1;
          ts.tv_nsec -= 1000000000L;
        }
        pthread_cond_timedwait(&g_stream_cond, &g_stream_lock, &ts);
      } else {
        pthread_mutex_unlock(&g_stream_lock);
        struct timespec ts = {wait_ms / 1000, (long)(wait_ms % 1000) * 1000000L};
        nanosleep(&ts, NULL);
        continue;
      }
    }
    pthread_mutex_unlock(&g_stream_lock);
  }
  return NULL;
}

static void stop_stream_worker(void) {
  pthread_mutex_lock(&g_stream_lock);
  g_stream_running = false;
  if (g_stream_cond_ready) {
    pthread_cond_signal(&g_stream_cond);
  }
  bool joinable = g_stream_thread_started;
  g_stream_thread_started = false;
  pthread_mutex_unlock(&g_stream_lock);
  if (joinable) pthread_join(g_stream_thread, NULL);
}

static bool g_held_keys[256] = {false};
static bool g_held_buttons[8] = {false};

static void release_all_x11_inputs_locked(void) {
  if (!g_display) return;
  for (int kc = 0; kc < 256; kc++) {
    if (g_held_keys[kc]) {
      XTestFakeKeyEvent(g_display, (KeyCode)kc, False, CurrentTime);
      g_held_keys[kc] = false;
    }
  }
  for (int btn = 1; btn < 8; btn++) {
    if (g_held_buttons[btn]) {
      XTestFakeButtonEvent(g_display, (unsigned int)btn, False, CurrentTime);
      g_held_buttons[btn] = false;
    }
  }
  XFlush(g_display);
}

static bool is_ignored_key(const char *key) {
  if (!key) return true;
  return strcasecmp(key, "capslock") == 0 || strcasecmp(key, "dead") == 0 ||
         strcasecmp(key, "process") == 0 || strcasecmp(key, "unidentified") == 0 ||
         strcasecmp(key, "fn") == 0 || strcasecmp(key, "altgraph") == 0 ||
         strcasecmp(key, "numlock") == 0 || strcasecmp(key, "scrolllock") == 0;
}

static bool is_modifier_key(const char *key) {
  if (!key) return false;
  return strcasecmp(key, "shift") == 0 || strcasecmp(key, "control") == 0 ||
         strcasecmp(key, "ctrl") == 0 || strcasecmp(key, "alt") == 0 ||
         strcasecmp(key, "option") == 0 || strcasecmp(key, "meta") == 0 ||
         strcasecmp(key, "command") == 0 || strcasecmp(key, "cmd") == 0;
}

static KeySym dom_key_to_keysym(const char *key) {
  if (!key || !key[0]) return NoSymbol;
  if (strcasecmp(key, "shift") == 0) return XK_Shift_L;
  if (strcasecmp(key, "control") == 0 || strcasecmp(key, "ctrl") == 0) return XK_Control_L;
  if (strcasecmp(key, "alt") == 0 || strcasecmp(key, "option") == 0) return XK_Alt_L;
  if (strcasecmp(key, "meta") == 0 || strcasecmp(key, "command") == 0 || strcasecmp(key, "cmd") == 0) {
    return XK_Super_L;
  }
  if (strcasecmp(key, "enter") == 0 || strcasecmp(key, "return") == 0) return XK_Return;
  if (strcasecmp(key, "tab") == 0) return XK_Tab;
  if (strcasecmp(key, "backspace") == 0) return XK_BackSpace;
  if (strcasecmp(key, "escape") == 0 || strcasecmp(key, "esc") == 0) return XK_Escape;
  if (strcasecmp(key, "delete") == 0) return XK_Delete;
  if (strcmp(key, " ") == 0 || strcasecmp(key, "space") == 0) return XK_space;
  if (strcasecmp(key, "arrowup") == 0 || strcasecmp(key, "up") == 0) return XK_Up;
  if (strcasecmp(key, "arrowdown") == 0 || strcasecmp(key, "down") == 0) return XK_Down;
  if (strcasecmp(key, "arrowleft") == 0 || strcasecmp(key, "left") == 0) return XK_Left;
  if (strcasecmp(key, "arrowright") == 0 || strcasecmp(key, "right") == 0) return XK_Right;
  if (strcasecmp(key, "home") == 0) return XK_Home;
  if (strcasecmp(key, "end") == 0) return XK_End;
  if (strcasecmp(key, "pageup") == 0) return XK_Page_Up;
  if (strcasecmp(key, "pagedown") == 0) return XK_Page_Down;
  if (strcasecmp(key, "insert") == 0) return XK_Insert;
  if (strcasecmp(key, "contextmenu") == 0) return XK_Menu;
  if (strcasecmp(key, "printscreen") == 0) return XK_Print;
  if (strcasecmp(key, "pause") == 0) return XK_Pause;
  if ((key[0] == 'F' || key[0] == 'f') && isdigit((unsigned char)key[1])) {
    long n = strtol(key + 1, NULL, 10);
    if (n >= 1 && n <= 12) return (KeySym)(XK_F1 + (n - 1));
  }
  if (strlen(key) == 1) {
    unsigned char ch = (unsigned char)key[0];
    if (ch >= 0x20 && ch <= 0x7E) return (KeySym)ch;
  }
  return XStringToKeysym(key);
}

/* Resolves a KeySym against a pre-fetched X11 keymap, returning keycode and whether Shift is needed. */
static bool resolve_x11_keysym_in_map(
    KeySym sym,
    const KeySym *map,
    int min_kc,
    int max_kc,
    int syms_per_kc,
    KeyCode *out_kc,
    bool *out_shift
) {
  for (int kc = min_kc; kc <= max_kc; kc++) {
    int base = (kc - min_kc) * syms_per_kc;
    if (syms_per_kc >= 1 && map[base] == sym) {
      *out_kc = (KeyCode)kc;
      *out_shift = false;
      return true;
    }
    if (syms_per_kc >= 2 && map[base + 1] == sym) {
      *out_kc = (KeyCode)kc;
      *out_shift = true;
      return true;
    }
  }
  KeyCode fallback = XKeysymToKeycode(g_display, sym);
  if (fallback != 0) {
    *out_kc = fallback;
    *out_shift = false;
    return true;
  }
  return false;
}

/* Resolves a KeySym in the active X11 keymap, returning keycode and whether Shift is needed. */
static bool resolve_x11_keysym(KeySym sym, KeyCode *out_kc, bool *out_shift) {
  int min_kc = 0, max_kc = 0;
  XDisplayKeycodes(g_display, &min_kc, &max_kc);
  int syms_per_kc = 0;
  KeySym *map = XGetKeyboardMapping(g_display, (KeyCode)min_kc, max_kc - min_kc + 1, &syms_per_kc);
  if (!map) return false;
  bool found = resolve_x11_keysym_in_map(sym, map, min_kc, max_kc, syms_per_kc, out_kc, out_shift);
  XFree(map);
  return found;
}

static size_t decode_utf8_codepoint(const char *s, uint32_t *out_cp) {
  unsigned char c = (unsigned char)s[0];
  if (c < 0x80) {
    *out_cp = c;
    return 1;
  }
  if ((c & 0xE0) == 0xC0 && s[1]) {
    *out_cp = ((uint32_t)(c & 0x1F) << 6) | ((uint32_t)(unsigned char)s[1] & 0x3F);
    return 2;
  }
  if ((c & 0xF0) == 0xE0 && s[1] && s[2]) {
    *out_cp = ((uint32_t)(c & 0x0F) << 12) |
              (((uint32_t)(unsigned char)s[1] & 0x3F) << 6) |
              ((uint32_t)(unsigned char)s[2] & 0x3F);
    return 3;
  }
  if ((c & 0xF8) == 0xF0 && s[1] && s[2] && s[3]) {
    *out_cp = ((uint32_t)(c & 0x07) << 18) |
              (((uint32_t)(unsigned char)s[1] & 0x3F) << 12) |
              (((uint32_t)(unsigned char)s[2] & 0x3F) << 6) |
              ((uint32_t)(unsigned char)s[3] & 0x3F);
    return 4;
  }
  *out_cp = c;
  return 1;
}

static void press_modifiers(const char *json, Bool is_press) {
  struct { const char *name; KeySym sym; } mods[] = {
      {"shift", XK_Shift_L},
      {"ctrl", XK_Control_L},
      {"alt", XK_Alt_L},
      {"meta", XK_Super_L},
  };
  for (size_t i = 0; i < 4; i++) {
    if (json_has_modifier(json, mods[i].name)) {
      KeyCode kc = XKeysymToKeycode(g_display, mods[i].sym);
      if (kc != 0) XTestFakeKeyEvent(g_display, kc, is_press, CurrentTime);
    }
  }
}

static unsigned int button_from_name(const char *name) {
  if (strcmp(name, "right") == 0) return 3;
  if (strcmp(name, "middle") == 0) return 2;
  return 1;
}

static void handle_command(const char *line) {
  long id = 0;
  char op[64] = {0};
  if (!json_get_long(line, "id", &id) || !json_get_string(line, "op", op, sizeof(op))) {
    return;
  }

  if (strcmp(op, "checkPermissions") == 0 || strcmp(op, "requestPermissions") == 0) {
    char buf[256];
    snprintf(
        buf,
        sizeof(buf),
        "{\"id\":%ld,\"ok\":true,\"screenRecording\":\"granted\",\"accessibility\":\"granted\"}",
        id
    );
    write_json_str(buf);
    return;
  }

  if (strcmp(op, "listDisplays") == 0) {
    pthread_mutex_lock(&g_x11_lock);
    int w = DisplayWidth(g_display, g_screen);
    int h = DisplayHeight(g_display, g_screen);
    pthread_mutex_unlock(&g_x11_lock);
    char buf[512];
    if (g_virtual_mode && g_virtual_display[0]) {
      snprintf(
          buf,
          sizeof(buf),
          "{\"id\":%ld,\"ok\":true,\"displays\":[{\"id\":\"0\",\"name\":\"Virtual Display (Xvfb)\","
          "\"isPrimary\":true,\"logicalWidth\":%d,\"logicalHeight\":%d,\"pixelWidth\":%d,"
          "\"pixelHeight\":%d,\"originX\":0,\"originY\":0,\"scaleFactor\":1,\"virtualDisplay\":\"%s\"}]}",
          id,
          w,
          h,
          w,
          h,
          g_virtual_display
      );
    } else {
      snprintf(
          buf,
          sizeof(buf),
          "{\"id\":%ld,\"ok\":true,\"displays\":[{\"id\":\"0\",\"name\":\"X11 Display\","
          "\"isPrimary\":true,\"logicalWidth\":%d,\"logicalHeight\":%d,\"pixelWidth\":%d,"
          "\"pixelHeight\":%d,\"originX\":0,\"originY\":0,\"scaleFactor\":1}]}",
          id,
          w,
          h,
          w,
          h
      );
    }
    write_json_str(buf);
    return;
  }

  if (strcmp(op, "startStream") == 0) {
    stop_stream_worker();
    long mw = 1280, mh = 800, q = 60, fps = 15;
    json_get_long(line, "maxWidth", &mw);
    json_get_long(line, "maxHeight", &mh);
    json_get_long(line, "quality", &q);
    json_get_long(line, "maxFps", &fps);
    pthread_mutex_lock(&g_stream_lock);
    g_stream_max_w = (int)mw;
    g_stream_max_h = (int)mh;
    g_stream_quality = (int)q;
    g_stream_fps = (int)fps;
    g_stream_activity = false;
    g_stream_running = true;
    g_stream_thread_started = (pthread_create(&g_stream_thread, NULL, stream_loop, NULL) == 0);
    pthread_mutex_unlock(&g_stream_lock);
    send_ok(id);
    return;
  }

  if (strcmp(op, "stopStream") == 0) {
    stop_stream_worker();
    send_ok(id);
    return;
  }

  if (strcmp(op, "captureFrame") == 0) {
    long mw = 1280, mh = 800, q = 60;
    json_get_long(line, "maxWidth", &mw);
    json_get_long(line, "maxHeight", &mh);
    json_get_long(line, "quality", &q);
    uint8_t *jpeg = NULL;
    size_t jpeg_len = 0;
    int pw = 0, ph = 0, lw = 0, lh = 0;
    if (!capture_x11_jpeg(
            (int)mw, (int)mh, (int)q, &jpeg, &jpeg_len, &pw, &ph, &lw, &lh, false, NULL
        ) ||
        !jpeg) {
      send_error(id, "Failed to capture X11 frame.");
      return;
    }
    write_capture_packet(
        (uint32_t)id, (uint32_t)pw, (uint32_t)ph, (uint32_t)lw, (uint32_t)lh, jpeg, jpeg_len
    );
    free(jpeg);
    return;
  }

  if (strcmp(op, "mouse") == 0) {
    char action[32] = "click";
    char button_name[16] = "left";
    double x = 0, y = 0;
    json_get_string(line, "action", action, sizeof(action));
    json_get_string(line, "button", button_name, sizeof(button_name));
    json_get_double(line, "x", &x);
    json_get_double(line, "y", &y);
    unsigned int btn = button_from_name(button_name);

    pthread_mutex_lock(&g_x11_lock);
    XTestFakeMotionEvent(g_display, g_screen, (int)x, (int)y, CurrentTime);
    if (strcmp(action, "down") == 0) {
      XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
      if (btn < 8) g_held_buttons[btn] = true;
    } else if (strcmp(action, "up") == 0) {
      XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
      if (btn < 8) g_held_buttons[btn] = false;
    } else if (strcmp(action, "click") == 0) {
      press_modifiers(line, True);
      XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
      XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
      press_modifiers(line, False);
    } else if (strcmp(action, "doubleClick") == 0 || strcmp(action, "tripleClick") == 0) {
      int clicks = strcmp(action, "tripleClick") == 0 ? 3 : 2;
      press_modifiers(line, True);
      for (int i = 0; i < clicks; i++) {
        XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
        XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
      }
      press_modifiers(line, False);
    }
    XFlush(g_display);
    pthread_mutex_unlock(&g_x11_lock);
    wake_stream_worker();
    send_ok(id);
    return;
  }

  if (strcmp(op, "drag") == 0) {
    char button_name[16] = "left";
    double fx = 0, fy = 0, tx = 0, ty = 0;
    json_get_string(line, "button", button_name, sizeof(button_name));
    json_get_double(line, "fromX", &fx);
    json_get_double(line, "fromY", &fy);
    json_get_double(line, "toX", &tx);
    json_get_double(line, "toY", &ty);
    unsigned int btn = button_from_name(button_name);

    pthread_mutex_lock(&g_x11_lock);
    XTestFakeMotionEvent(g_display, g_screen, (int)fx, (int)fy, CurrentTime);
    XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
    XFlush(g_display);
    const int steps = 10;
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / (double)steps;
      int px = (int)(fx + (tx - fx) * t);
      int py = (int)(fy + (ty - fy) * t);
      XTestFakeMotionEvent(g_display, g_screen, px, py, CurrentTime);
      XFlush(g_display);
      struct timespec ts = {0, 8 * 1000 * 1000};
      nanosleep(&ts, NULL);
    }
    XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
    XFlush(g_display);
    pthread_mutex_unlock(&g_x11_lock);
    wake_stream_worker();
    send_ok(id);
    return;
  }

  if (strcmp(op, "scroll") == 0) {
    double x = 0, y = 0, dx = 0, dy = 0;
    json_get_double(line, "x", &x);
    json_get_double(line, "y", &y);
    json_get_double(line, "deltaX", &dx);
    json_get_double(line, "deltaY", &dy);
    // Convention: positive deltaY scrolls DOWN (button 5), negative scrolls UP (button 4).
    int v_ticks = (int)(dy / 40.0);
    if (v_ticks == 0 && dy != 0) v_ticks = dy > 0 ? 1 : -1;
    int h_ticks = (int)(dx / 40.0);
    if (h_ticks == 0 && dx != 0) h_ticks = dx > 0 ? 1 : -1;

    pthread_mutex_lock(&g_x11_lock);
    XTestFakeMotionEvent(g_display, g_screen, (int)x, (int)y, CurrentTime);
    if (v_ticks != 0) {
      unsigned int btn = v_ticks > 0 ? 5 : 4;
      int n = abs(v_ticks) > 20 ? 20 : abs(v_ticks);
      for (int i = 0; i < n; i++) {
        XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
        XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
      }
    }
    if (h_ticks != 0) {
      unsigned int btn = h_ticks > 0 ? 7 : 6;
      int n = abs(h_ticks) > 20 ? 20 : abs(h_ticks);
      for (int i = 0; i < n; i++) {
        XTestFakeButtonEvent(g_display, btn, True, CurrentTime);
        XTestFakeButtonEvent(g_display, btn, False, CurrentTime);
      }
    }
    XFlush(g_display);
    pthread_mutex_unlock(&g_x11_lock);
    wake_stream_worker();
    send_ok(id);
    return;
  }

  if (strcmp(op, "key") == 0) {
    char action[16] = "press";
    char key[64] = {0};
    json_get_string(line, "action", action, sizeof(action));
    json_get_string(line, "key", key, sizeof(key));
    if (is_ignored_key(key)) {
      send_ok(id);
      return;
    }
    KeySym sym = dom_key_to_keysym(key);
    if (sym == NoSymbol) {
      send_error(id, "Unknown key symbol.");
      return;
    }
    pthread_mutex_lock(&g_x11_lock);
    KeyCode kc = 0;
    bool needs_shift = false;
    bool mapped = resolve_x11_keysym(sym, &kc, &needs_shift);
    if (!mapped || kc == 0) {
      pthread_mutex_unlock(&g_x11_lock);
      send_error(id, "Key is not mapped in the current X11 keymap.");
      return;
    }
    KeyCode shift_kc = XKeysymToKeycode(g_display, XK_Shift_L);
    KeyCode ctrl_kc = XKeysymToKeycode(g_display, XK_Control_L);
    KeyCode alt_kc = XKeysymToKeycode(g_display, XK_Alt_L);
    KeyCode meta_kc = XKeysymToKeycode(g_display, XK_Super_L);
    bool mod_key = is_modifier_key(key);
    bool ctrl_held = (ctrl_kc != 0 && g_held_keys[ctrl_kc]) || json_has_modifier(line, "ctrl");
    bool alt_held = (alt_kc != 0 && g_held_keys[alt_kc]) || json_has_modifier(line, "alt");
    bool meta_held = (meta_kc != 0 && g_held_keys[meta_kc]) || json_has_modifier(line, "meta");
    bool printable_single = !mod_key && strlen(key) == 1 && (unsigned char)key[0] >= 0x20 &&
                            (unsigned char)key[0] <= 0x7E;
    // Windows AltGr arrives as Ctrl+Alt together on a non-letter symbol; treat as printable text, not a shortcut.
    bool is_altgr_symbol = printable_single && ctrl_held && alt_held && !meta_held &&
                           !isalpha((unsigned char)key[0]);
    bool shortcut_held = meta_held || (ctrl_held && !is_altgr_symbol);

    if (strcmp(action, "down") == 0) {
      if (printable_single && !shortcut_held) {
        // Atomic tap with exact host-layout modifiers: neutralize held Shift/Alt/AltGr so AZERTY/Mac/Win
        // clients produce the exact character (e.g. Shift+& -> '1', Option+( -> '{') on a US Xvfb keymap.
        bool shift_held = shift_kc != 0 && g_held_keys[shift_kc];
        bool alt_key_held = alt_kc != 0 && g_held_keys[alt_kc];
        bool ctrl_key_held = ctrl_kc != 0 && g_held_keys[ctrl_kc];
        bool add_shift = needs_shift && shift_kc != 0 && !shift_held;
        bool drop_shift = !needs_shift && shift_held;
        // Neutralize Alt only for punctuation symbols (Mac Option+{,},[,],|,\,~) so Alt+f/Alt+1 shortcuts stay intact.
        bool drop_alt = alt_key_held && !isalnum((unsigned char)key[0]);
        bool drop_ctrl = is_altgr_symbol && ctrl_key_held;
        if (drop_ctrl) XTestFakeKeyEvent(g_display, ctrl_kc, False, CurrentTime);
        if (drop_alt) XTestFakeKeyEvent(g_display, alt_kc, False, CurrentTime);
        if (drop_shift) XTestFakeKeyEvent(g_display, shift_kc, False, CurrentTime);
        if (add_shift) XTestFakeKeyEvent(g_display, shift_kc, True, CurrentTime);
        XTestFakeKeyEvent(g_display, kc, True, CurrentTime);
        XTestFakeKeyEvent(g_display, kc, False, CurrentTime);
        if (add_shift) XTestFakeKeyEvent(g_display, shift_kc, False, CurrentTime);
        if (drop_shift) XTestFakeKeyEvent(g_display, shift_kc, True, CurrentTime);
        if (drop_alt) XTestFakeKeyEvent(g_display, alt_kc, True, CurrentTime);
        if (drop_ctrl) XTestFakeKeyEvent(g_display, ctrl_kc, True, CurrentTime);
      } else {
        XTestFakeKeyEvent(g_display, kc, True, CurrentTime);
        g_held_keys[kc] = true;
      }
    } else if (strcmp(action, "up") == 0) {
      if (g_held_keys[kc]) {
        XTestFakeKeyEvent(g_display, kc, False, CurrentTime);
        g_held_keys[kc] = false;
      }
    } else {
      bool explicit_shift = json_has_modifier(line, "shift");
      press_modifiers(line, True);
      if (needs_shift && !explicit_shift && shift_kc != 0) {
        XTestFakeKeyEvent(g_display, shift_kc, True, CurrentTime);
      }
      XTestFakeKeyEvent(g_display, kc, True, CurrentTime);
      XTestFakeKeyEvent(g_display, kc, False, CurrentTime);
      if (needs_shift && !explicit_shift && shift_kc != 0) {
        XTestFakeKeyEvent(g_display, shift_kc, False, CurrentTime);
      }
      press_modifiers(line, False);
    }
    XFlush(g_display);
    pthread_mutex_unlock(&g_x11_lock);
    wake_stream_worker();
    send_ok(id);
    return;
  }

  if (strcmp(op, "releaseAll") == 0) {
    pthread_mutex_lock(&g_x11_lock);
    release_all_x11_inputs_locked();
    pthread_mutex_unlock(&g_x11_lock);
    send_ok(id);
    return;
  }

  if (strcmp(op, "type") == 0) {
    size_t text_cap = strlen(line) + 1;
    char *text = (char *)calloc(1, text_cap);
    if (!text) {
      send_error(id, "Out of memory.");
      return;
    }
    json_get_string(line, "text", text, text_cap);
    pthread_mutex_lock(&g_x11_lock);
    int min_kc = 0, max_kc = 0, syms_per_kc = 0;
    XDisplayKeycodes(g_display, &min_kc, &max_kc);
    KeySym *map =
        XGetKeyboardMapping(g_display, (KeyCode)min_kc, max_kc - min_kc + 1, &syms_per_kc);
    if (!map) {
      pthread_mutex_unlock(&g_x11_lock);
      free(text);
      send_error(id, "Failed to read X11 keyboard mapping.");
      return;
    }
    KeyCode shift_kc = XKeysymToKeycode(g_display, XK_Shift_L);
    // Validate the entire string before typing anything so a failed call never partially types text.
    size_t unmapped = 0;
    for (size_t i = 0; text[i];) {
      uint32_t cp = 0;
      i += decode_utf8_codepoint(text + i, &cp);
      KeySym sym = (cp == '\n') ? XK_Return
                 : (cp == '\t') ? XK_Tab
                 : ((cp >= 0x20 && cp <= 0x7E) || (cp >= 0xA0 && cp <= 0xFF)) ? (KeySym)cp
                 : (KeySym)(0x01000000U | cp);
      KeyCode kc = 0;
      bool needs_shift = false;
      if (!resolve_x11_keysym_in_map(sym, map, min_kc, max_kc, syms_per_kc, &kc, &needs_shift) ||
          kc == 0) {
        unmapped++;
      }
    }
    if (unmapped > 0) {
      XFree(map);
      pthread_mutex_unlock(&g_x11_lock);
      free(text);
      char err[128];
      snprintf(
          err,
          sizeof(err),
          "%zu character(s) cannot be typed in the active X11 keymap.",
          unmapped
      );
      send_error(id, err);
      return;
    }
    for (size_t i = 0; text[i];) {
      uint32_t cp = 0;
      i += decode_utf8_codepoint(text + i, &cp);
      KeySym sym = (cp == '\n') ? XK_Return
                 : (cp == '\t') ? XK_Tab
                 : ((cp >= 0x20 && cp <= 0x7E) || (cp >= 0xA0 && cp <= 0xFF)) ? (KeySym)cp
                 : (KeySym)(0x01000000U | cp);
      KeyCode kc = 0;
      bool needs_shift = false;
      if (!resolve_x11_keysym_in_map(sym, map, min_kc, max_kc, syms_per_kc, &kc, &needs_shift) ||
          kc == 0) {
        continue;
      }
      if (needs_shift && shift_kc != 0) XTestFakeKeyEvent(g_display, shift_kc, True, CurrentTime);
      XTestFakeKeyEvent(g_display, kc, True, CurrentTime);
      XTestFakeKeyEvent(g_display, kc, False, CurrentTime);
      if (needs_shift && shift_kc != 0) XTestFakeKeyEvent(g_display, shift_kc, False, CurrentTime);
    }
    XFree(map);
    XFlush(g_display);
    pthread_mutex_unlock(&g_x11_lock);
    wake_stream_worker();
    free(text);
    send_ok(id);
    return;
  }

  send_error(id, "Unsupported desktop driver operation.");
}

static Display *open_or_spawn_display(bool prefer_virtual) {
  const char *env_display = getenv("DISPLAY");
  const char *env_wayland = getenv("WAYLAND_DISPLAY");
  if (!prefer_virtual && env_display && env_display[0]) {
    Display *d = XOpenDisplay(env_display);
    if (d) {
      g_virtual_mode = false;
      return d;
    }
  }
  if (!prefer_virtual && env_wayland && env_wayland[0] && (!env_display || !env_display[0])) {
    fprintf(
        stderr,
        "t3-desktop-driver: pure Wayland without XWayland DISPLAY is not supported yet; run headless/Xvfb or X11.\n"
    );
    return NULL;
  }

  for (int disp_num = 99; disp_num <= 120; disp_num++) {
    char lock_path[64];
    snprintf(lock_path, sizeof(lock_path), "/tmp/.X%d-lock", disp_num);
    if (access(lock_path, F_OK) == 0) continue;

    char disp_str[16];
    snprintf(disp_str, sizeof(disp_str), ":%d", disp_num);
    pid_t pid = fork();
    if (pid == 0) {
      freopen("/dev/null", "w", stdout);
      freopen("/dev/null", "w", stderr);
      execlp("Xvfb", "Xvfb", disp_str, "-screen", "0", "1280x800x24", "-nolisten", "tcp", (char *)NULL);
      _exit(127);
    }
    if (pid > 0) {
      g_xvfb_pid = pid;
      for (int attempt = 0; attempt < 30; attempt++) {
        Display *d = XOpenDisplay(disp_str);
        if (d) {
          setenv("DISPLAY", disp_str, 1);
          g_virtual_mode = true;
          snprintf(g_virtual_display, sizeof(g_virtual_display), "%s", disp_str);
          return d;
        }
        int status = 0;
        if (waitpid(pid, &status, WNOHANG) != 0) {
          g_xvfb_pid = -1;
          break;
        }
        struct timespec ts = {0, 100 * 1000 * 1000};
        nanosleep(&ts, NULL);
      }
      cleanup_xvfb();
    }
  }
  return NULL;
}

int main(int argc, char **argv) {
  bool prefer_virtual = false;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
      prefer_virtual = (strcmp(argv[i + 1], "virtual") == 0);
      i++;
    }
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = handle_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);
  atexit(cleanup_xvfb);

  pthread_condattr_t cond_attr;
  if (pthread_condattr_init(&cond_attr) == 0) {
    pthread_condattr_setclock(&cond_attr, CLOCK_MONOTONIC);
    g_stream_cond_ready = (pthread_cond_init(&g_stream_cond, &cond_attr) == 0);
    pthread_condattr_destroy(&cond_attr);
  }

  XInitThreads();
  XSetErrorHandler(x11_error_handler);
  g_display = open_or_spawn_display(prefer_virtual);
  if (!g_display) {
    fprintf(stderr, "t3-desktop-driver: failed to connect to X11 or start Xvfb.\n");
    return 1;
  }
  g_screen = DefaultScreen(g_display);

  char *line = NULL;
  size_t line_cap = 0;
  while (!g_exiting && getline(&line, &line_cap, stdin) != -1) {
    if (line[0] == '\n' || line[0] == '\r') continue;
    handle_command(line);
  }
  free(line);

  stop_stream_worker();
  if (g_display) {
    pthread_mutex_lock(&g_capture_lock);
    pthread_mutex_lock(&g_x11_lock);
#ifdef HAVE_XSHM
    cleanup_shm_locked();
#endif
    release_all_x11_inputs_locked();
    pthread_mutex_unlock(&g_x11_lock);
    pthread_mutex_unlock(&g_capture_lock);
    XCloseDisplay(g_display);
    g_display = NULL;
  }
  if (g_stream_cond_ready) {
    pthread_cond_destroy(&g_stream_cond);
    g_stream_cond_ready = false;
  }
  cleanup_xvfb();
  return 0;
}
