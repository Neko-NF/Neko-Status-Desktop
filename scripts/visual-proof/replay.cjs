'use strict';

// Exercise the visual fixture and the real page module without booting the
// production preload or creating a browser window. Only the health card is mounted.
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = process.cwd();
const script = (name) => new vm.Script(fs.readFileSync(path.join(root, name), 'utf8'), { filename: name });
const fixture = script('tests/visual/visual-preload.js');
const page = script('src/renderer/js/pages/activity.page.js');

async function replay(extraRead, agentMissing = false) {
  const window = {};
  const card = { dataset: {} };
  const document = {
    getElementById: (name) => name === 'activityHealthCard' ? card : null,
    querySelectorAll: () => [],
  };
  const contextBridge = { exposeInMainWorld: (key, value) => { window[key] = value; } };
  fixture.runInNewContext({
    process: { versions: {} },
    require: (module) => {
      if (module === 'electron') return { contextBridge };
      if (module === '../../src/shared/ipc-contracts') return { IPC_EVENTS: {} };
      throw new Error('Unexpected dependency');
    },
  });
  let state;
  const ActivityClient = {
    getState: async () => (state = await window.nekoIPC.getActivityState()),
    bootstrap: () => window.nekoIPC.manageActivity('bootstrap'),
  };
  window._nekoModules = { services: { ActivityClient } };
  page.runInNewContext({ window, document });
  const results = [];
  const refresh = async (scenario) => {
    await window._nekoModules.pages.ActivityPage.refresh(true);
    results.push({ scenario, result: state.code ?? state.revision, displayed: card.dataset.tone });
  };
  for (const scenario of ['activity-healthy', 'activity-error', 'activity-long', 'activity-share-long']) {
    const longList = scenario === 'activity-long' || scenario === 'activity-share-long';
    window.__nekoVisual.setScenario(scenario, { agentMissing: longList && agentMissing });
    await refresh(scenario);
  }
  if (extraRead) await refresh('same scenario, second read');
  return results;
}

if (require.main === module) {
  replay(false).then(console.table)
    .then(() => replay(true)).then(console.table)
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}

module.exports = { replay };
