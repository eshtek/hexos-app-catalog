import type { HookContext } from "../_lib/hook_context";

export async function run(ctx: HookContext) {
  if (!ctx.increaseTranscodeMemory) ctx.fail("Update HexOS before increasing memory.");
  await ctx.increaseTranscodeMemory();
}
