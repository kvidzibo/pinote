// Local Pi launch preferences shared by Electron and the command expander.
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type ThinkingLevel = typeof THINKING_LEVELS[number];
/** The model and thinking level for Pi Child's children. */
export type ChildWorkerOptions = { childModel?: string; childThinking?: ThinkingLevel };
export type LaunchOptions = { launchModel?: string; launchThinking?: ThinkingLevel };

export const validLaunchThinking = (v: unknown): v is typeof THINKING_LEVELS[number] =>
  THINKING_LEVELS.some(level => v === level);
// Provider-qualified model ids may themselves contain slashes or colons.
export const validLaunchModel = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 512 && /^\w[\w.-]*\/[^\p{C}\s{}]+$/u.test(v);
/** The value of PI_CHILD_LAUNCH, which Pi Child reads as overrides for this Pi process; empty without a choice. */
export function childLaunch({ childModel: model, childThinking: thinking }: ChildWorkerOptions): string {
  return model || thinking ? JSON.stringify({ ...(model && { model }), ...(thinking && { thinking }) }) : '';
}
