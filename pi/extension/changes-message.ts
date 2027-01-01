// The backend bundles this file without Pi's dependencies: import no npm packages here.
/** The user's own message about a task the judge completed. */
export const changesMessage = (task: number, text: string) => `I checked task #${task}, which Judge had completed, and it needs changes. The task is open again. What is merged stays: make the changes as new work.\n\n${text}`;
