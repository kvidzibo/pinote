// Prints which extension file provides a model, then exits. Runs as the only extension of a throwaway Pi process.
import { DefaultResourceLoader, getAgentDir, ModelRuntime, resolveCliModel, SettingsManager } from '@earendil-works/pi-coding-agent';

export default async function providerProbe() {
  const model = process.env.PINOTE_PROBE_MODEL, provider = model.slice(0, model.indexOf('/'));
  let owner = null;
  // A model Pi has by itself needs no extension, whatever extensions do to its provider.
  if (!resolveCliModel({ cliModel: model, modelRuntime: await ModelRuntime.create({ allowModelNetwork: false }) }).model) {
    const cwd = process.cwd(), agentDir = getAgentDir();
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }) });
    await loader.reload();
    // Until a session starts, registrations wait in a queue, each with the file that made it.
    const { pendingProviderRegistrations: configured, pendingNativeProviderRegistrations: native } = loader.getExtensions().runtime;
    const files = new Set([...configured.filter(({ name }) => name === provider), ...native.filter(({ provider: { id } }) => id === provider)].map(({ extensionPath }) => extensionPath));
    // Several files shaping one provider depend on each other, so one alone could behave differently.
    if (files.size === 1) [owner] = files;
  }
  // Extensions loaded above may print too.
  process.stdout.write(`\npinote-provider ${JSON.stringify(owner)}\n`, () => process.exit(0));
  await new Promise(() => {}); // Never go on to a session.
}
