// Opens a task's action bar and clicks one action. A task render that lands after the bar opens (a refresh
// after a write) closes it, so a bar that closed before the click is opened again; a bar still open that
// refuses the click is a failure. The bar leaves out Start and Open task while the row shows them.
export async function selectTaskAction(page, id, label) {
  const element = { Start: 'start', 'Open task': 'preview' }[label], inline = page.locator(`.task-row[data-id="${id}"] [data-row-element="${element}"]`);
  if (element && await inline.count() && await inline.isVisible()) return inline.click();
  const bar = page.getByRole('toolbar', { name: new RegExp(`^Actions for task ${id}:`) });
  // Until an earlier action on it is saved, the row will be drawn again: that would close the bar.
  await page.locator(`.task-row[data-id="${id}"]:not([aria-busy="true"])`).waitFor();
  for (let attempt = 1; ; attempt++) {
    await page.getByRole('button', { name: `Actions for task ${id}`, exact: true }).click();
    try { await bar.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 }); return; }
    catch (error) { if (attempt === 3 || await bar.count()) throw error; }
  }
}
