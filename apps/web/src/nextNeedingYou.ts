/** Invokes navigation to the oldest thread, bot, or workflow waiting on the user. */
type JumpToNextNeedingYou = () => boolean;

let registeredJumper: JumpToNextNeedingYou | null = null;

export function registerNextNeedingYou(jumper: JumpToNextNeedingYou): () => void {
  registeredJumper = jumper;
  return () => {
    if (registeredJumper === jumper) registeredJumper = null;
  };
}

export function jumpToNextNeedingYou(): boolean {
  return registeredJumper?.() ?? false;
}
