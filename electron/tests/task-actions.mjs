// Opens a task's action bar and clicks one action. A task render that lands after the bar opens (a refresh
// after a write) closes it, so a bar that closed before the click is opened again; a bar still open that
// refuses the click is a failure.
export async function selectTaskAction(page, id, label) {
  const bar = page.getByRole('toolbar', { name: new RegExp(`^Actions for task ${id}:`) });
  for (let attempt = 1; ; attempt++) {
    await page.getByRole('button', { name: `Actions for task ${id}`, exact: true }).click();
    try { await bar.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 }); return; }
    catch (error) { if (attempt === 3 || await bar.count()) throw error; }
  }
}
