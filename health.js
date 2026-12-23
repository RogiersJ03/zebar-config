import { createShared, runScript } from './helper.js';

export const healthErrors = {
  'bad-config': 'The config file is not valid JSON. Use "Edit JSON" to fix it.',
  unavailable: 'Could not run the health checks.',
};

export function createHealth() {
  return createShared('health', async previous => {
    try {
      return await runScript('health.ps1', ['check']);
    } catch (error) {
      console.error('Could not run the health checks.', error);
      return { ...previous, error: 'unavailable' };
    }
  });
}

// Always start from the file, so that edits made by hand are kept.
async function updateConfig(change) {
  const { text } = await runScript('health.ps1', ['read']);
  const config = JSON.parse(text);
  config.checks = change(config.checks ?? []);
  const { saved } = await runScript('health.ps1', ['save'], {
    ZEBAR_HEALTH_CONFIG: `${JSON.stringify(config, null, 2)}\n`,
  });
  if (!saved) throw new Error('The health check config was not saved.');
}

export function addCheck(check) {
  return updateConfig(checks => [...checks, check]);
}

export function removeCheck({ name, url }) {
  return updateConfig(checks => {
    const index = checks.findIndex(check => (check?.name ?? '') === name && check?.url === url);
    return checks.filter((_, i) => i !== index);
  });
}

export function editConfig() {
  return runScript('health.ps1', ['edit']);
}

// Returns null when the address can't be checked.
export function parseAddress(input) {
  const text = input.trim();
  const isLocal = /^(localhost|127\.|\[::1\])/i.test(text);
  const address = text.includes('://') ? text : `${isLocal ? 'http' : 'https'}://${text}`;
  try {
    const { protocol, hostname, port } = new URL(address);
    const isValid = protocol === 'tcp:' ? port : ['http:', 'https:'].includes(protocol);
    return hostname && isValid && !/[\s"]/.test(address) ? address : null;
  } catch {
    return null;
  }
}
