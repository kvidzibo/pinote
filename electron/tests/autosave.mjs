// A Settings tab's save has settled and left nothing unsaved; a save that worked shows nothing.
export const settingsSaved = (page, label) => page.waitForFunction(id => { const tab = document.getElementById(id); return !!tab && !tab.classList.contains('unsaved') && !tab.closest('[data-saving]'); }, `settings-tab-${label.toLowerCase()}`);
// Opens a section tab in Settings → Pi.
export const piSection = (page, name) => page.getByRole('tablist',{name:'Pi settings',exact:true}).getByRole('tab',{name,exact:true}).click();
// Sets Settings → Editor → Autosave through the UI. Flows that click Settings Save buttons run with it off.
export async function setAutosave(page, on) {
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  const settings = page.getByRole('dialog',{name:'Settings',exact:true}), pane = page.locator('#settings-pane-editor');
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-editor').click();
  await pane.getByRole('checkbox',{name:'Autosave',exact:true}).setChecked(on);
  // Turning it off saves at once; turning it on is a change made without Autosave, saved with Save.
  if (on) await pane.getByRole('button',{name:'Save new task editor settings',exact:true}).click();
  await settingsSaved(page,'Editor');
  await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'});
}
