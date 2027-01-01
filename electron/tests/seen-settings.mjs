// Saved states that hold this have no new settings, so no tab of Settings counts any.
import { settingsList } from '../settings-list.mjs';
import { allSeen } from '../src/new-settings.ts';

export const settings = settingsList(), seenSettings = allSeen(settings);
