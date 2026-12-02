import { connectHost } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountSeparator,
  mountSwitch,
  mountTextField,
  mountText,
} from '@openchamber/sdk/ui';

type Config = {
  appId: string;
  enabled: boolean;
  pauseWhenUnfocused: boolean;
  detailsTemplate: string;
  stateTemplate: string;
  connected: boolean;
  lastError: string | null;
  variables: string[];
  preview: { details: string; state: string };
  presence: { kind: string; text: string; project: string | null };
};

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root')!;

let state: Config | null = null;
let draftAppId = '';
let draftDetails = '';
let draftState = '';
let mounted = false;

const box = () => document.createElement('div');

const bannerBox = box();
const appIdBox = box();
const appIdSaveBox = box();
const templateSeparatorBox = box();
const detailsBox = box();
const stateBox = box();
const linesSaveBox = box();
const previewBox = box();
const previewSeparatorBox = box();
const separatorBox = box();
const enabledBox = box();
const focusBox = box();
const hintBox = box();

const banner = mountBanner(bannerBox, { tone: 'info', title: 'Loading…' });
const appIdField = mountTextField(appIdBox, {
  label: 'Discord application ID',
  value: '',
  mono: true,
  placeholder: '123456789012345678',
  helper: 'Art asset key: openchamber (Rich Assets in your Discord app).',
  onChange: (value) => {
    draftAppId = value;
    paintSave();
  },
});
const appIdSave = mountButton(appIdSaveBox, {
  label: 'Save ID',
  disabled: true,
  onClick: () => {
    void save({ appId: draftAppId });
  },
});

mountSeparator(templateSeparatorBox, { label: 'Presence lines' });

const detailsField = mountTextField(detailsBox, {
  label: 'First line',
  value: '',
  mono: true,
  placeholder: '{{project}}',
  helper: 'Shown under your name.',
  onChange: (value) => {
    draftDetails = value;
    paintSave();
  },
});
const stateField = mountTextField(stateBox, {
  label: 'Second line',
  value: '',
  mono: true,
  placeholder: '{{state}}',
  helper: 'Shown under the first line.',
  onChange: (value) => {
    draftState = value;
    paintSave();
  },
});
const preview = mountText(previewBox, { text: '' });
const linesSave = mountButton(linesSaveBox, {
  label: 'Save lines',
  disabled: true,
  onClick: () => {
    void save({ detailsTemplate: draftDetails, stateTemplate: draftState });
  },
});
mountSeparator(previewSeparatorBox, { label: 'Preview' });
previewSeparatorBox.style.display = 'none';

mountSeparator(separatorBox, { label: 'Privacy' });
const enabledSwitch = mountSwitch(enabledBox, {
  label: 'Show presence',
  description: 'Off clears your Discord activity at once.',
  checked: true,
  onChange: (checked) => void save({ enabled: checked }),
});
const focusSwitch = mountSwitch(focusBox, {
  label: 'Hide while OpenChamber is in the background',
  description: 'Clears your Discord activity when no OpenChamber window has focus, and brings it back when you return.',
  checked: true,
  onChange: (checked) => void save({ pauseWhenUnfocused: checked }),
});
mountText(hintBox, {
  text: 'Your Discord friends see this. Turn it off from the Discord section in Work Status at any time.',
});

const paintSave = () => {
  appIdSave.update({ disabled: !state || draftAppId.trim() === state.appId });
  linesSave.update({
    disabled:
      !state ||
      (draftDetails === state.detailsTemplate && draftState === state.stateTemplate),
  });
};

const variableHelp = () =>
  `Variables: ${(state?.variables ?? ['state', 'project', 'session']).map((name) => `{{${name}}}`).join(', ')}. Aliases: {{sess_name}}, {{proj}}, {{dir}}, {{timer}}.`;

const paint = () => {
  if (!state) {
    banner.update({
      tone: 'info',
      title: 'Discord service not reachable',
      body: 'Approve the local service in Settings → Extensions, then reopen this panel.',
    });
    appIdField.update({ disabled: true });
    paintSave();
    return;
  }
  appIdField.update({ disabled: false });
  if (!state.appId) {
    banner.update({
      tone: 'info',
      title: 'Add your Discord application ID',
      body: 'Create an app at discord.com/developers → General Information, copy its Application ID, paste it below and Save.',
    });
  } else if (!state.connected) {
    banner.update({
      tone: 'warning',
      title: 'Discord desktop is not running',
      body: state.lastError ? `${state.lastError}. Presence returns when Discord is open.` : 'Presence returns when Discord is open.',
    });
  } else {
    banner.update({
      tone: 'success',
      title: 'Connected to Discord',
      body: `Showing: ${state.preview.details || '—'} / ${state.preview.state || '—'}`,
    });
  }
  detailsField.update({ helper: variableHelp() });
  stateField.update({ helper: variableHelp() });
  preview.update({
    text: state.appId ? `${state.preview.details || '(empty)'}\n\n${state.preview.state || '(empty)'}` : '',
  });
  previewSeparatorBox.style.display = state.appId ? '' : 'none';
  enabledSwitch.update({ checked: state.enabled });
  focusSwitch.update({ checked: state.pauseWhenUnfocused });
  paintSave();
};

const load = async () => {
  try {
    const answer = await host.serviceRequest({ method: 'GET', path: '/config' });
    state = JSON.parse(answer.body) as Config;
    draftAppId = state.appId;
    draftDetails = state.detailsTemplate;
    draftState = state.stateTemplate;
    appIdField.update({ value: state.appId });
    detailsField.update({ value: state.detailsTemplate });
    stateField.update({ value: state.stateTemplate });
  } catch {
    state = null;
  }
  paint();
};

const save = async (patch: Record<string, unknown>) => {
  try {
    const answer = await host.serviceRequest({ method: 'POST', path: '/config', body: JSON.stringify(patch) });
    state = JSON.parse(answer.body) as Config;
    if ('appId' in patch) {
      draftAppId = state.appId;
      appIdField.update({ value: state.appId });
    }
    if ('detailsTemplate' in patch) {
      draftDetails = state.detailsTemplate;
      detailsField.update({ value: state.detailsTemplate });
    }
    if ('stateTemplate' in patch) {
      draftState = state.stateTemplate;
      stateField.update({ value: state.stateTemplate });
    }
    void host.toast({ kind: 'success', message: 'Saved' });
  } catch {
    void host.toast({ kind: 'error', message: 'Could not save: is the local service approved?' });
    return;
  }
  paint();
};

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  root.append(
    bannerBox,
    appIdBox,
    appIdSaveBox,
    templateSeparatorBox,
    detailsBox,
    stateBox,
    linesSaveBox,
    previewSeparatorBox,
    previewBox,
    separatorBox,
    enabledBox,
    focusBox,
    hintBox,
  );
  void load();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void load();
});
