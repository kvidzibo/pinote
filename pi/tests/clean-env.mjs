// Preloaded by the test scripts: a Pi session's variables make the CLI treat tests as agent commands.
// Tests set the ones they need afterwards.
for (const name of Object.keys(process.env)) if (/^(PI_|PINOTE)/.test(name)) delete process.env[name];
