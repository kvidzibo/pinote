// The backend bundles this file without Pi's dependencies: import no npm packages here.
/** The user's own message about a task the judge completed. */
export const changesMessage = (task: number, text: string) => `I checked task #${task}, which Judge had completed, and it needs changes. The task is open again. What is merged stays: make the changes as new work.\n\n${text}`;
/** The user's answer to what the judge left to them. `question`: the judge's reason, for a new session that does not know it. */
export const answerMessage = (task: number, text: string, question?: string) => `${question === undefined ? '' : `The Pi session that worked on task #${task} is gone. Judge left this to me: ${question}\n\n`}My answer about task #${task}, so you can go on:\n\n${text}`;
