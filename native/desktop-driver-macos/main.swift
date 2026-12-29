import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Framed Binary Stdout Protocol
// [1 byte type][4 bytes big-endian payload length][payload]
// type 0x01 = JSON response/event
// type 0x02 = stream frame [4B pixelW][4B pixelH][4B logicalW][4B logicalH][JPEG]
// type 0x03 = captureFrame response [4B reqId][4B pixelW][4B pixelH][4B logicalW][4B logicalH][JPEG]

private let packetTypeJSON: UInt8 = 0x01
private let packetTypeFrame: UInt8 = 0x02
private let packetTypeCapture: UInt8 = 0x03

private final class PacketWriter: @unchecked Sendable {
  private let lock = NSLock()

  private func writeAll(_ bytes: UnsafeRawPointer, count: Int) {
    var written = 0
    while written < count {
      let n = Darwin.write(STDOUT_FILENO, bytes.advanced(by: written), count - written)
      if n > 0 {
        written += n
      } else if n < 0 && errno == EINTR {
        continue
      } else {
        break
      }
    }
  }

  private func writePacket(type: UInt8, prefix: Data = Data(), payload: Data) {
    var header = Data(capacity: 5)
    header.append(type)
    var lengthBE = UInt32(prefix.count + payload.count).bigEndian
    withUnsafeBytes(of: &lengthBE) { header.append(contentsOf: $0) }

    lock.lock()
    defer { lock.unlock() }
    header.withUnsafeBytes { buf in
      if let base = buf.baseAddress { writeAll(base, count: header.count) }
    }
    if !prefix.isEmpty {
      prefix.withUnsafeBytes { buf in
        if let base = buf.baseAddress { writeAll(base, count: prefix.count) }
      }
    }
    if !payload.isEmpty {
      payload.withUnsafeBytes { buf in
        if let base = buf.baseAddress { writeAll(base, count: payload.count) }
      }
    }
  }

  func sendJSON(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict) else { return }
    writePacket(type: packetTypeJSON, payload: data)
  }

  func sendFrame(
    pixelWidth: Int,
    pixelHeight: Int,
    logicalWidth: Int,
    logicalHeight: Int,
    jpeg: Data
  ) {
    var prefix = Data(capacity: 16)
    for value in [pixelWidth, pixelHeight, logicalWidth, logicalHeight] {
      var be = UInt32(max(0, value)).bigEndian
      withUnsafeBytes(of: &be) { prefix.append(contentsOf: $0) }
    }
    writePacket(type: packetTypeFrame, prefix: prefix, payload: jpeg)
  }

  func sendCapture(
    id: Int,
    pixelWidth: Int,
    pixelHeight: Int,
    logicalWidth: Int,
    logicalHeight: Int,
    jpeg: Data
  ) {
    var prefix = Data(capacity: 20)
    for value in [id, pixelWidth, pixelHeight, logicalWidth, logicalHeight] {
      var be = UInt32(max(0, value)).bigEndian
      withUnsafeBytes(of: &be) { prefix.append(contentsOf: $0) }
    }
    writePacket(type: packetTypeCapture, prefix: prefix, payload: jpeg)
  }
}

private let writer = PacketWriter()

// MARK: - JPEG Encoding

private final class FrameEncoder: @unchecked Sendable {
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private let srgbColorSpace =
    CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

  private func encodeCIImage(_ ciImage: CIImage, quality: Int) -> Data? {
    let q = Double(max(20, min(95, quality))) / 100.0
    let options: [CIImageRepresentationOption: Any] = [
      CIImageRepresentationOption(
        rawValue: kCGImageDestinationLossyCompressionQuality as String
      ): q
    ]
    return ciContext.jpegRepresentation(of: ciImage, colorSpace: srgbColorSpace, options: options)
  }

  private func encodeCGImageFallback(_ cgImage: CGImage, quality: Int) -> Data? {
    let outData = NSMutableData()
    guard
      let dest = CGImageDestinationCreateWithData(
        outData, UTType.jpeg.identifier as CFString, 1, nil
      )
    else { return nil }
    let q = Double(max(20, min(95, quality))) / 100.0
    CGImageDestinationAddImage(
      dest, cgImage, [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary
    )
    guard CGImageDestinationFinalize(dest) else { return nil }
    return outData as Data
  }

  func encodeJPEG(cgImage: CGImage, maxWidth: Int, maxHeight: Int, quality: Int) -> (
    data: Data, width: Int, height: Int
  )? {
    let srcW = cgImage.width
    let srcH = cgImage.height
    guard srcW > 0, srcH > 0 else { return nil }

    let scaleX = maxWidth > 0 && srcW > maxWidth ? Double(maxWidth) / Double(srcW) : 1.0
    let scaleY = maxHeight > 0 && srcH > maxHeight ? Double(maxHeight) / Double(srcH) : 1.0
    let scale = min(scaleX, scaleY)

    let targetImage: CGImage
    let outW: Int
    let outH: Int

    if scale < 0.999 {
      outW = max(2, Int((Double(srcW) * scale).rounded()))
      outH = max(2, Int((Double(srcH) * scale).rounded()))
      let colorSpace = cgImage.colorSpace ?? srgbColorSpace
      guard
        let ctx = CGContext(
          data: nil,
          width: outW,
          height: outH,
          bitsPerComponent: 8,
          bytesPerRow: 0,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue
            | CGBitmapInfo.byteOrder32Little.rawValue
        )
      else { return nil }
      ctx.interpolationQuality = .medium
      ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: outW, height: outH))
      guard let scaled = ctx.makeImage() else { return nil }
      targetImage = scaled
    } else {
      targetImage = cgImage
      outW = srcW
      outH = srcH
    }

    if let data = encodeCIImage(CIImage(cgImage: targetImage), quality: quality) {
      return (data, outW, outH)
    }
    guard let fallback = encodeCGImageFallback(targetImage, quality: quality) else { return nil }
    return (fallback, outW, outH)
  }

  func encodePixelBuffer(
    _ pixelBuffer: CVPixelBuffer,
    maxWidth: Int,
    maxHeight: Int,
    quality: Int
  ) -> (data: Data, width: Int, height: Int)? {
    let srcW = CVPixelBufferGetWidth(pixelBuffer)
    let srcH = CVPixelBufferGetHeight(pixelBuffer)
    guard srcW > 0, srcH > 0 else { return nil }

    let scaleX = maxWidth > 0 && srcW > maxWidth ? Double(maxWidth) / Double(srcW) : 1.0
    let scaleY = maxHeight > 0 && srcH > maxHeight ? Double(maxHeight) / Double(srcH) : 1.0
    let scale = min(scaleX, scaleY)

    var ciImage = CIImage(cvPixelBuffer: pixelBuffer)
    let outW: Int
    let outH: Int
    if scale < 0.999 {
      outW = max(2, Int((Double(srcW) * scale).rounded()))
      outH = max(2, Int((Double(srcH) * scale).rounded()))
      ciImage = ciImage.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    } else {
      outW = srcW
      outH = srcH
    }

    if let data = encodeCIImage(ciImage, quality: quality) {
      return (data, outW, outH)
    }
    guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent),
      let fallback = encodeCGImageFallback(cgImage, quality: quality)
    else { return nil }
    return (fallback, outW, outH)
  }
}

private let encoder = FrameEncoder()

// MARK: - Display & Filter Cache

private final class DisplayCache: @unchecked Sendable {
  private let lock = NSLock()
  private var displays: [SCDisplay] = []
  private var filters: [CGDirectDisplayID: SCContentFilter] = [:]

  func invalidate() {
    lock.withLock {
      displays.removeAll()
      filters.removeAll()
    }
  }

  func refresh() async throws -> [SCDisplay] {
    let content = try await SCShareableContent.excludingDesktopWindows(
      false, onScreenWindowsOnly: true
    )
    lock.withLock {
      displays = content.displays
      filters.removeAll()
    }
    return content.displays
  }

  func resolve(displayId: String?, forceRefresh: Bool = false) async throws -> (
    display: SCDisplay, filter: SCContentFilter, fromCache: Bool
  ) {
    let cachedDisplays = forceRefresh ? [] : lock.withLock { displays }
    let wasCached = !cachedDisplays.isEmpty
    let list = wasCached ? cachedDisplays : (try await refresh())

    if wasCached, let requestedId = displayId,
      !list.contains(where: { String($0.displayID) == requestedId })
    {
      invalidate()
      return try await resolve(displayId: displayId, forceRefresh: true)
    }

    let targetDisplay =
      list.first(where: { displayId != nil && String($0.displayID) == displayId! })
      ?? list.first(where: { $0.displayID == CGMainDisplayID() })
      ?? list.first
    guard let display = targetDisplay else {
      throw NSError(
        domain: "T3DesktopDriver",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "No captureable display found."]
      )
    }

    // Main thread blocks on readLine without a RunLoop, so reconfiguration callbacks may not fire;
    // verify the cached display is still online with the same logical bounds.
    if wasCached {
      let bounds = CGDisplayBounds(display.displayID)
      let currentW = Int(bounds.size.width.rounded())
      let currentH = Int(bounds.size.height.rounded())
      if CGDisplayIsOnline(display.displayID) == 0 || currentW != display.width
        || currentH != display.height
      {
        invalidate()
        return try await resolve(displayId: displayId, forceRefresh: true)
      }
    }

    if let existingFilter = lock.withLock({ filters[display.displayID] }) {
      return (display, existingFilter, wasCached)
    }

    let filter = SCContentFilter(display: display, excludingWindows: [])
    lock.withLock {
      filters[display.displayID] = filter
    }
    return (display, filter, wasCached)
  }
}

private let displayCache = DisplayCache()

private func hashPixelBuffer(_ pixelBuffer: CVPixelBuffer) -> UInt64 {
  CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return 0 }
  let width = CVPixelBufferGetWidth(pixelBuffer)
  let height = CVPixelBufferGetHeight(pixelBuffer)
  let bpr = CVPixelBufferGetBytesPerRow(pixelBuffer)
  var hash: UInt64 = 14695981039346656037
  hash ^= (UInt64(width) << 32) | UInt64(height)
  hash &*= 1099511628211
  // Sample every 2nd row and every 4th 32-bit pixel (matches Linux driver density; catches single-char edits).
  var y = 0
  while y < height {
    let row = base.advanced(by: y * bpr).assumingMemoryBound(to: UInt32.self)
    var x = 0
    while x < width {
      hash ^= UInt64(row[x])
      hash &*= 1099511628211
      x += 4
    }
    y += 2
  }
  return hash
}

// MARK: - Stream Controller

private final class ScreenStreamController: NSObject, SCStreamOutput, SCStreamDelegate,
  @unchecked Sendable
{
  private let queue = DispatchQueue(label: "t3.desktop-driver.stream", qos: .userInteractive)
  private let lock = NSLock()
  private var stream: SCStream?
  private var maxWidth = 1280
  private var maxHeight = 800
  private var quality = 60
  private var logicalWidth = 1280
  private var logicalHeight = 800
  private var lastFrameHash: UInt64 = 0
  private var hasLastFrameHash = false
  private var generation: UInt64 = 0

  func start(
    displayId: String,
    maxWidth: Int,
    maxHeight: Int,
    quality: Int,
    maxFps: Int
  ) async throws {
    await stop()

    var resolved = try await displayCache.resolve(displayId: displayId)
    let startWithResolved = {
      (display: SCDisplay, filter: SCContentFilter) async throws -> SCStream in
      let config = SCStreamConfiguration()
      let scaleFactor = CGDisplayModeScale(display.displayID)
      let pixelW = Int((Double(display.width) * scaleFactor).rounded())
      let pixelH = Int((Double(display.height) * scaleFactor).rounded())
      let ratio = min(
        1.0,
        min(
          Double(max(320, maxWidth)) / Double(max(1, pixelW)),
          Double(max(200, maxHeight)) / Double(max(1, pixelH))
        )
      )
      config.width = max(2, Int((Double(pixelW) * ratio).rounded()) & ~1)
      config.height = max(2, Int((Double(pixelH) * ratio).rounded()) & ~1)
      let clampedFps = max(1, min(30, maxFps))
      config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(clampedFps))
      config.queueDepth = 3
      config.showsCursor = true
      config.pixelFormat = kCVPixelFormatType_32BGRA

      self.lock.withLock {
        self.maxWidth = maxWidth
        self.maxHeight = maxHeight
        self.quality = quality
        self.logicalWidth = display.width
        self.logicalHeight = display.height
        self.lastFrameHash = 0
        self.hasLastFrameHash = false
        self.generation &+= 1
      }

      let scStream = SCStream(filter: filter, configuration: config, delegate: self)
      try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
      try await scStream.startCapture()
      return scStream
    }

    let scStream: SCStream
    do {
      scStream = try await startWithResolved(resolved.display, resolved.filter)
    } catch {
      guard resolved.fromCache else { throw error }
      displayCache.invalidate()
      resolved = try await displayCache.resolve(displayId: displayId, forceRefresh: true)
      scStream = try await startWithResolved(resolved.display, resolved.filter)
    }

    lock.withLock {
      self.stream = scStream
    }
  }

  func stop() async {
    let current = lock.withLock { () -> SCStream? in
      let prev = stream
      stream = nil
      hasLastFrameHash = false
      lastFrameHash = 0
      generation &+= 1
      return prev
    }
    if let current {
      try? await current.stopCapture()
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    let wasCurrent = lock.withLock { () -> Bool in
      guard self.stream === stream else { return false }
      self.stream = nil
      hasLastFrameHash = false
      generation &+= 1
      return true
    }
    guard wasCurrent else { return }
    displayCache.invalidate()
    writer.sendJSON([
      "event": "streamStopped",
      "reason": error.localizedDescription,
    ])
  }

  func stream(
    _ stream: SCStream,
    didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .screen, sampleBuffer.isValid else { return }
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(
      sampleBuffer, createIfNecessary: false
    ) as? [[SCStreamFrameInfo: Any]],
      let statusRaw = attachments.first?[.status] as? Int,
      let status = SCFrameStatus(rawValue: statusRaw),
      status != .complete
    {
      return
    }
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

    // SCStream enforces minimumFrameInterval and delivers serially on self.queue; do not drop
    // frames by post-encode timestamp or the final frame of a change burst can be lost.
    let (gen, prevHash, hasPrev, maxW, maxH, q, lw, lh) = lock.withLock {
      (generation, lastFrameHash, hasLastFrameHash, maxWidth, maxHeight, quality, logicalWidth, logicalHeight)
    }

    let hash = hashPixelBuffer(pixelBuffer)
    if hasPrev && hash == prevHash {
      return
    }

    let encoded = encoder.encodePixelBuffer(
      pixelBuffer, maxWidth: maxW, maxHeight: maxH, quality: q
    )

    let shouldSend = lock.withLock { () -> Bool in
      guard generation == gen, encoded != nil else { return false }
      lastFrameHash = hash
      hasLastFrameHash = true
      return true
    }

    if shouldSend, let encoded {
      writer.sendFrame(
        pixelWidth: encoded.width,
        pixelHeight: encoded.height,
        logicalWidth: lw,
        logicalHeight: lh,
        jpeg: encoded.data
      )
    }
  }
}

private let streamController = ScreenStreamController()

// MARK: - Display Discovery & Single-Frame Capture

private func CGDisplayModeScale(_ displayID: CGDirectDisplayID) -> Double {
  guard let mode = CGDisplayCopyDisplayMode(displayID) else { return 1.0 }
  let logicalW = mode.width
  let pixelW = mode.pixelWidth
  guard logicalW > 0 else { return 1.0 }
  return max(1.0, Double(pixelW) / Double(logicalW))
}

private func displayOrigin(_ displayID: CGDirectDisplayID) -> CGPoint {
  CGDisplayBounds(displayID).origin
}

private func listDisplaysPayload() async throws -> [[String: Any]] {
  let displays = try await displayCache.refresh()
  let mainId = CGMainDisplayID()
  let screensById: [CGDirectDisplayID: NSScreen] = Dictionary(
    uniqueKeysWithValues: NSScreen.screens.compactMap { screen in
      guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
      else { return nil }
      return (CGDirectDisplayID(num.uint32Value), screen)
    }
  )

  return displays.enumerated().map { index, display in
    let bounds = CGDisplayBounds(display.displayID)
    let scale = CGDisplayModeScale(display.displayID)
    let rawName = screensById[display.displayID]?.localizedName.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let name = (rawName?.isEmpty == false ? rawName! : "Display \(index + 1)")
    return [
      "id": String(display.displayID),
      "name": name,
      "isPrimary": display.displayID == mainId,
      "logicalWidth": max(1, display.width),
      "logicalHeight": max(1, display.height),
      "pixelWidth": max(1, Int((Double(display.width) * scale).rounded())),
      "pixelHeight": max(1, Int((Double(display.height) * scale).rounded())),
      "originX": Int(bounds.origin.x.rounded()),
      "originY": Int(bounds.origin.y.rounded()),
      "scaleFactor": scale,
    ]
  }
}

private struct CapturedFrame {
  let pixelWidth: Int
  let pixelHeight: Int
  let logicalWidth: Int
  let logicalHeight: Int
  let jpeg: Data
}

private func captureSingleFrame(
  displayId: String?,
  maxWidth: Int,
  maxHeight: Int,
  quality: Int
) async throws -> CapturedFrame {
  let captureWith = { (display: SCDisplay, filter: SCContentFilter) async throws -> CapturedFrame in
    let config = SCStreamConfiguration()
    let scale = CGDisplayModeScale(display.displayID)
    let pixelW = Int((Double(display.width) * scale).rounded())
    let pixelH = Int((Double(display.height) * scale).rounded())
    let ratio = min(
      1.0,
      min(
        Double(max(320, maxWidth)) / Double(max(1, pixelW)),
        Double(max(200, maxHeight)) / Double(max(1, pixelH))
      )
    )
    config.width = max(2, Int((Double(pixelW) * ratio).rounded()) & ~1)
    config.height = max(2, Int((Double(pixelH) * ratio).rounded()) & ~1)
    config.showsCursor = true

    let cgImage = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config
    )
    guard
      let encoded = encoder.encodeJPEG(
        cgImage: cgImage, maxWidth: maxWidth, maxHeight: maxHeight, quality: quality
      )
    else {
      throw NSError(
        domain: "T3DesktopDriver",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "JPEG encoding failed."]
      )
    }

    return CapturedFrame(
      pixelWidth: encoded.width,
      pixelHeight: encoded.height,
      logicalWidth: display.width,
      logicalHeight: display.height,
      jpeg: encoded.data
    )
  }

  let resolved = try await displayCache.resolve(displayId: displayId)
  do {
    return try await captureWith(resolved.display, resolved.filter)
  } catch {
    guard resolved.fromCache else { throw error }
    displayCache.invalidate()
    let refreshed = try await displayCache.resolve(displayId: displayId, forceRefresh: true)
    return try await captureWith(refreshed.display, refreshed.filter)
  }
}

// MARK: - Input Injection (CGEvent + Layout-Aware UCKeyTranslate)

private final class InputState: @unchecked Sendable {
  private let lock = NSLock()
  private var pressedButtons = Set<String>()
  private var lastClickTime: TimeInterval = 0
  private var lastClickPoint = CGPoint.zero
  private var lastClickButton = ""
  private var clickCount: Int64 = 1

  func recordDown(button: String, point: CGPoint) -> Int64 {
    lock.lock()
    defer { lock.unlock() }
    pressedButtons.insert(button)
    let now = ProcessInfo.processInfo.systemUptime
    let dist = hypot(point.x - lastClickPoint.x, point.y - lastClickPoint.y)
    if button == lastClickButton && (now - lastClickTime) <= 0.5 && dist <= 6.0 {
      clickCount = min(clickCount + 1, 3)
    } else {
      clickCount = 1
    }
    lastClickTime = now
    lastClickPoint = point
    lastClickButton = button
    return clickCount
  }

  func recordUp(button: String) -> Int64 {
    lock.lock()
    defer { lock.unlock() }
    pressedButtons.remove(button)
    return clickCount
  }

  func activeDragButton() -> String? {
    lock.lock()
    defer { lock.unlock() }
    if pressedButtons.contains("left") { return "left" }
    if pressedButtons.contains("right") { return "right" }
    if pressedButtons.contains("middle") { return "middle" }
    return nil
  }

  func drainPressedButtons() -> (Set<String>, CGPoint) {
    lock.lock()
    defer { lock.unlock() }
    let buttons = pressedButtons
    pressedButtons.removeAll()
    return (buttons, lastClickPoint)
  }
}

private let inputState = InputState()

private func resolveGlobalPoint(x: Double, y: Double, displayId: String?) -> CGPoint {
  if let idStr = displayId, let idVal = UInt32(idStr) {
    let origin = displayOrigin(CGDirectDisplayID(idVal))
    return CGPoint(x: origin.x + x, y: origin.y + y)
  }
  return CGPoint(x: x, y: y)
}

private func cgEventFlags(from modifiers: [String]?) -> CGEventFlags {
  var flags: CGEventFlags = []
  for mod in modifiers ?? [] {
    switch mod.lowercased() {
    case "shift": flags.insert(.maskShift)
    case "ctrl", "control": flags.insert(.maskControl)
    case "alt", "option": flags.insert(.maskAlternate)
    case "meta", "cmd", "command": flags.insert(.maskCommand)
    default: break
    }
  }
  return flags
}

private func cgMouseButton(from name: String?) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
  switch name?.lowercased() {
  case "right": return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
  case "middle": return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
  default: return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
  }
}

private func postMouse(
  action: String,
  x: Double,
  y: Double,
  button: String?,
  modifiers: [String]?,
  displayId: String?
) {
  let point = resolveGlobalPoint(x: x, y: y, displayId: displayId)
  let flags = cgEventFlags(from: modifiers)
  let buttonName = button?.lowercased() ?? "left"
  let (btn, downType, upType, _) = cgMouseButton(from: buttonName)

  let post = { (type: CGEventType, mouseBtn: CGMouseButton, clickState: Int64) in
    guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: mouseBtn)
    else { return }
    ev.flags = flags
    if clickState > 0 {
      ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    }
    ev.post(tap: .cghidEventTap)
  }

  switch action {
  case "move":
    if let held = inputState.activeDragButton() {
      let (heldBtn, _, _, dragType) = cgMouseButton(from: held)
      post(dragType, heldBtn, 0)
    } else {
      post(.mouseMoved, .left, 0)
    }
  case "down":
    let state = inputState.recordDown(button: buttonName, point: point)
    post(downType, btn, state)
  case "up":
    let state = inputState.recordUp(button: buttonName)
    post(upType, btn, state)
  case "click":
    post(.mouseMoved, .left, 0)
    post(downType, btn, 1)
    post(upType, btn, 1)
  case "doubleClick":
    post(.mouseMoved, .left, 0)
    post(downType, btn, 1)
    post(upType, btn, 1)
    post(downType, btn, 2)
    post(upType, btn, 2)
  case "tripleClick":
    post(.mouseMoved, .left, 0)
    for step in 1...3 {
      post(downType, btn, Int64(step))
      post(upType, btn, Int64(step))
    }
  default:
    break
  }
}

private func postDrag(
  fromX: Double,
  fromY: Double,
  toX: Double,
  toY: Double,
  button: String?,
  displayId: String?
) {
  let start = resolveGlobalPoint(x: fromX, y: fromY, displayId: displayId)
  let end = resolveGlobalPoint(x: toX, y: toY, displayId: displayId)
  let (btn, downType, upType, dragType) = cgMouseButton(from: button)

  if let moveEv = CGEvent(
    mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left
  ) {
    moveEv.post(tap: .cghidEventTap)
  }
  if let downEv = CGEvent(
    mouseEventSource: nil, mouseType: downType, mouseCursorPosition: start, mouseButton: btn
  ) {
    downEv.setIntegerValueField(.mouseEventClickState, value: 1)
    downEv.post(tap: .cghidEventTap)
  }

  let steps = 10
  for i in 1...steps {
    let t = Double(i) / Double(steps)
    let pt = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
    if let dragEv = CGEvent(
      mouseEventSource: nil, mouseType: dragType, mouseCursorPosition: pt, mouseButton: btn
    ) {
      dragEv.post(tap: .cghidEventTap)
    }
    usleep(8_000)
  }

  if let upEv = CGEvent(
    mouseEventSource: nil, mouseType: upType, mouseCursorPosition: end, mouseButton: btn
  ) {
    upEv.setIntegerValueField(.mouseEventClickState, value: 1)
    upEv.post(tap: .cghidEventTap)
  }
}

private func postScroll(x: Double, y: Double, deltaX: Double, deltaY: Double, displayId: String?) {
  let point = resolveGlobalPoint(x: x, y: y, displayId: displayId)
  if let move = CGEvent(
    mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left
  ) {
    move.post(tap: .cghidEventTap)
  }
  // Convention: positive deltaY scrolls DOWN; macOS CGEvent positive wheel1 scrolls UP, so negate.
  let clampedY = max(-10_000.0, min(10_000.0, deltaY.isFinite ? deltaY.rounded() : 0.0))
  let clampedX = max(-10_000.0, min(10_000.0, deltaX.isFinite ? deltaX.rounded() : 0.0))
  if let scroll = CGEvent(
    scrollWheelEvent2Source: nil,
    units: .pixel,
    wheelCount: 2,
    wheel1: -Int32(clampedY),
    wheel2: -Int32(clampedX),
    wheel3: 0
  ) {
    scroll.post(tap: .cghidEventTap)
  }
}

private func releaseAllInputs() {
  let (buttons, point) = inputState.drainPressedButtons()
  for buttonName in buttons {
    let (btn, _, upType, _) = cgMouseButton(from: buttonName)
    if let ev = CGEvent(
      mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: btn
    ) {
      ev.post(tap: .cghidEventTap)
    }
  }
}

private let specialKeycodeMap: [String: CGKeyCode] = [
  "return": 0x24, "enter": 0x24, "tab": 0x30, "space": 0x31, " ": 0x31,
  "backspace": 0x33, "delete": 0x75, "escape": 0x35, "esc": 0x35,
  "arrowleft": 0x7B, "left": 0x7B, "arrowright": 0x7C, "right": 0x7C,
  "arrowdown": 0x7D, "down": 0x7D, "arrowup": 0x7E, "up": 0x7E,
  "home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
  "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61,
  "f7": 0x62, "f8": 0x64, "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
]

private let standaloneModifierKeys: Set<String> = [
  "shift", "control", "ctrl", "alt", "option", "meta", "command", "cmd",
  "capslock", "fn", "dead", "process", "unidentified",
  "altgraph", "contextmenu", "insert", "numlock", "scrolllock", "pause", "printscreen",
]

/// Caches keycode tables for the active macOS keyboard layout so shortcuts avoid 256x UCKeyTranslate per key.
private final class KeyboardLayoutCache: @unchecked Sendable {
  private let lock = NSLock()
  private var cachedSourceId: String?
  private var unshiftedExact: [String: CGKeyCode] = [:]
  private var unshiftedLower: [String: CGKeyCode] = [:]
  private var shiftedExact: [String: CGKeyCode] = [:]

  func lookup(_ targetChar: String) -> (CGKeyCode, Bool)? {
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else {
      return nil
    }
    let sourceId: String
    if let rawId = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) {
      sourceId = unsafeBitCast(rawId, to: CFString.self) as String
    } else {
      sourceId = ""
    }

    lock.lock()
    defer { lock.unlock() }

    if cachedSourceId != sourceId || sourceId.isEmpty {
      guard let rawData = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else {
        return nil
      }
      let layoutData = unsafeBitCast(rawData, to: CFData.self)
      guard let layoutPtr = CFDataGetBytePtr(layoutData) else { return nil }
      let keyboardLayout = UnsafeRawPointer(layoutPtr).assumingMemoryBound(
        to: UCKeyboardLayout.self)
      let keyboardType = UInt32(LMGetKbdType())

      unshiftedExact.removeAll(keepingCapacity: true)
      unshiftedLower.removeAll(keepingCapacity: true)
      shiftedExact.removeAll(keepingCapacity: true)

      for (modState, isShifted) in [(UInt32(0), false), (UInt32(shiftKey >> 8), true)] {
        for code in UInt16(0)..<UInt16(128) {
          var deadKeyState: UInt32 = 0
          var chars = [UniChar](repeating: 0, count: 4)
          var length = 0
          let status = UCKeyTranslate(
            keyboardLayout,
            code,
            UInt16(kUCKeyActionDisplay),
            modState,
            keyboardType,
            OptionBits(kUCKeyTranslateNoDeadKeysBit),
            &deadKeyState,
            chars.count,
            &length,
            &chars
          )
          if status == noErr, length > 0 {
            let produced = String(utf16CodeUnits: chars, count: length)
            let kc = CGKeyCode(code)
            if isShifted {
              if shiftedExact[produced] == nil { shiftedExact[produced] = kc }
            } else {
              if unshiftedExact[produced] == nil { unshiftedExact[produced] = kc }
              let lower = produced.lowercased()
              if unshiftedLower[lower] == nil { unshiftedLower[lower] = kc }
            }
          }
        }
      }
      cachedSourceId = sourceId
    }

    if let kc = unshiftedExact[targetChar] { return (kc, false) }
    if let kc = unshiftedLower[targetChar.lowercased()] { return (kc, false) }
    if let kc = shiftedExact[targetChar] { return (kc, true) }
    return nil
  }
}

private let keyboardLayoutCache = KeyboardLayoutCache()

private func lookupKeycodeInCurrentLayout(_ targetChar: String) -> (CGKeyCode, Bool)? {
  keyboardLayoutCache.lookup(targetChar)
}

private func postKey(action: String, key: String, modifiers: [String]?) throws {
  let lower = key.lowercased()
  if standaloneModifierKeys.contains(lower) {
    // Modifier state is already carried on the chord event; standalone presses are a no-op.
    return
  }

  var flags = cgEventFlags(from: modifiers)
  let singleScalar = key.unicodeScalars.count == 1 ? key.unicodeScalars.first : nil
  let isAsciiLetter =
    singleScalar.map { ($0.value >= 65 && $0.value <= 90) || ($0.value >= 97 && $0.value <= 122) }
    ?? false
  // Windows AltGr arrives as Ctrl+Alt on non-letter symbols; treat as printable Unicode, not a shortcut.
  let isAltGrSymbol =
    singleScalar != nil && !isAsciiLetter && flags.contains(.maskControl)
    && flags.contains(.maskAlternate) && !flags.contains(.maskCommand)
  let isShortcut = flags.contains(.maskCommand) || (flags.contains(.maskControl) && !isAltGrSymbol)
  let keycode: CGKeyCode
  if let special = specialKeycodeMap[lower] {
    keycode = special
  } else if !isShortcut && singleScalar != nil {
    // Route printable text (including Shift and Option/AltGr characters like { } [ ] | \ ~ é)
    // via Unicode string injection so cross-layout keyboards always produce the exact character.
    if action == "down" || action == "press" {
      postType(text: key)
    }
    return
  } else if key.count == 1, let resolved = lookupKeycodeInCurrentLayout(key) {
    keycode = resolved.0
    if resolved.1 && !flags.contains(.maskShift) {
      flags.insert(.maskShift)
    }
  } else {
    throw NSError(
      domain: "T3DesktopDriver",
      code: 4,
      userInfo: [NSLocalizedDescriptionKey: "Unsupported key: \(key)"]
    )
  }

  let emit = { (down: Bool) in
    guard let ev = CGEvent(keyboardEventSource: nil, virtualKey: keycode, keyDown: down) else {
      return
    }
    ev.flags = flags
    ev.post(tap: .cghidEventTap)
  }

  switch action {
  case "down": emit(true)
  case "up": emit(false)
  default:
    emit(true)
    emit(false)
  }
}

private func postType(text: String) {
  // Chunk along Unicode scalar boundaries (max 16 UTF-16 units) so surrogate pairs are never split.
  var chunk: [UniChar] = []
  chunk.reserveCapacity(16)

  let flush = {
    guard !chunk.isEmpty else { return }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
      let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
    {
      down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
      up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    }
    chunk.removeAll(keepingCapacity: true)
  }

  for scalar in text.unicodeScalars {
    let units = Array(scalar.utf16)
    if chunk.count + units.count > 16 {
      flush()
    }
    chunk.append(contentsOf: units)
  }
  flush()
}

// MARK: - Command Dispatch

private func permissionsPayload(prompt: Bool) -> [String: Any] {
  let screenGranted: Bool
  if prompt {
    screenGranted = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
  } else {
    screenGranted = CGPreflightScreenCaptureAccess()
  }
  let axGranted: Bool
  if prompt {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    axGranted = AXIsProcessTrustedWithOptions(opts)
  } else {
    axGranted = AXIsProcessTrusted()
  }
  return [
    "screenRecording": screenGranted ? "granted" : "denied",
    "accessibility": axGranted ? "granted" : "denied",
  ]
}

private func handleCommand(_ cmd: [String: Any]) async {
  guard let id = cmd["id"] as? Int, let op = cmd["op"] as? String else { return }

  do {
    switch op {
    case "checkPermissions":
      var res: [String: Any] = ["id": id, "ok": true, "op": op]
      for (k, v) in permissionsPayload(prompt: false) { res[k] = v }
      writer.sendJSON(res)

    case "requestPermissions":
      var res: [String: Any] = ["id": id, "ok": true, "op": op]
      for (k, v) in permissionsPayload(prompt: true) { res[k] = v }
      writer.sendJSON(res)

    case "listDisplays":
      let displays = try await listDisplaysPayload()
      writer.sendJSON(["id": id, "ok": true, "op": op, "displays": displays])

    case "startStream":
      let displayId = (cmd["displayId"] as? String) ?? String(CGMainDisplayID())
      let maxWidth = (cmd["maxWidth"] as? Int) ?? 1280
      let maxHeight = (cmd["maxHeight"] as? Int) ?? 800
      let quality = (cmd["quality"] as? Int) ?? 60
      let maxFps = (cmd["maxFps"] as? Int) ?? 18
      try await streamController.start(
        displayId: displayId, maxWidth: maxWidth, maxHeight: maxHeight, quality: quality,
        maxFps: maxFps
      )
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "stopStream":
      await streamController.stop()
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "captureFrame":
      let displayId = cmd["displayId"] as? String
      let maxWidth = (cmd["maxWidth"] as? Int) ?? 1280
      let maxHeight = (cmd["maxHeight"] as? Int) ?? 800
      let quality = (cmd["quality"] as? Int) ?? 75
      let frame = try await captureSingleFrame(
        displayId: displayId, maxWidth: maxWidth, maxHeight: maxHeight, quality: quality
      )
      writer.sendCapture(
        id: id,
        pixelWidth: frame.pixelWidth,
        pixelHeight: frame.pixelHeight,
        logicalWidth: frame.logicalWidth,
        logicalHeight: frame.logicalHeight,
        jpeg: frame.jpeg
      )

    case "mouse":
      let action = (cmd["action"] as? String) ?? "click"
      let x = (cmd["x"] as? Double) ?? Double((cmd["x"] as? Int) ?? 0)
      let y = (cmd["y"] as? Double) ?? Double((cmd["y"] as? Int) ?? 0)
      let button = cmd["button"] as? String
      let modifiers = cmd["modifiers"] as? [String]
      let displayId = cmd["displayId"] as? String
      postMouse(
        action: action, x: x, y: y, button: button, modifiers: modifiers, displayId: displayId
      )
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "drag":
      let fromX = (cmd["fromX"] as? Double) ?? Double((cmd["fromX"] as? Int) ?? 0)
      let fromY = (cmd["fromY"] as? Double) ?? Double((cmd["fromY"] as? Int) ?? 0)
      let toX = (cmd["toX"] as? Double) ?? Double((cmd["toX"] as? Int) ?? 0)
      let toY = (cmd["toY"] as? Double) ?? Double((cmd["toY"] as? Int) ?? 0)
      let button = cmd["button"] as? String
      let displayId = cmd["displayId"] as? String
      postDrag(
        fromX: fromX, fromY: fromY, toX: toX, toY: toY, button: button, displayId: displayId
      )
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "scroll":
      let x = (cmd["x"] as? Double) ?? Double((cmd["x"] as? Int) ?? 0)
      let y = (cmd["y"] as? Double) ?? Double((cmd["y"] as? Int) ?? 0)
      let deltaX = (cmd["deltaX"] as? Double) ?? Double((cmd["deltaX"] as? Int) ?? 0)
      let deltaY = (cmd["deltaY"] as? Double) ?? Double((cmd["deltaY"] as? Int) ?? 0)
      let displayId = cmd["displayId"] as? String
      postScroll(x: x, y: y, deltaX: deltaX, deltaY: deltaY, displayId: displayId)
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "key":
      let action = (cmd["action"] as? String) ?? "press"
      let key = (cmd["key"] as? String) ?? ""
      let modifiers = cmd["modifiers"] as? [String]
      try postKey(action: action, key: key, modifiers: modifiers)
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "type":
      let text = (cmd["text"] as? String) ?? ""
      postType(text: text)
      writer.sendJSON(["id": id, "ok": true, "op": op])

    case "releaseAll":
      releaseAllInputs()
      writer.sendJSON(["id": id, "ok": true, "op": op])

    default:
      writer.sendJSON(["id": id, "ok": false, "op": op, "error": "Unknown op: \(op)"])
    }
  } catch {
    writer.sendJSON(["id": id, "ok": false, "op": op, "error": error.localizedDescription])
  }
}

// MARK: - Entry Point

@main
struct T3DesktopDriverMain {
  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    CGDisplayRegisterReconfigurationCallback(
      { _, _, _ in displayCache.invalidate() },
      nil
    )
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      guard let data = trimmed.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { continue }
      await handleCommand(obj)
    }
    await streamController.stop()
  }
}
