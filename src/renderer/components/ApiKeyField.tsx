import { useState } from 'react';

import type { AppState, KeyValidationResult } from '../../shared/types';
import { FIREWORKS_CONSOLE_URL, GROQ_CONSOLE_URL } from '../../shared/models';
import { useT } from '../lib/i18n';
import { useAction } from '../lib/store';
import { Icon } from './Icon';
import { Button, Chip, Notice } from './ui';

interface KeyFieldProps {
  state: AppState;
  onState: (next: AppState) => void;
}

interface ProviderKey {
  keySet: boolean;
  texts: { label: string; verify: string; rejected: string; getKey: string };
  placeholder: string;
  consoleUrl: string;
  save: (key: string) => Promise<{ result: KeyValidationResult; state: AppState }>;
  clear: () => Promise<AppState>;
}

export function GroqKeyField({ state, onState }: KeyFieldProps) {
  const t = useT();
  return (
    <ApiKeyField
      onState={onState}
      provider={{
        keySet: state.engine.groqKeySet,
        texts: t.groqKey,
        placeholder: 'gsk_…',
        consoleUrl: GROQ_CONSOLE_URL,
        save: (key) => window.yap.saveGroqKey(key),
        clear: () => window.yap.clearGroqKey(),
      }}
    />
  );
}

export function FireworksKeyField({ state, onState }: KeyFieldProps) {
  const t = useT();
  return (
    <ApiKeyField
      onState={onState}
      provider={{
        keySet: state.engine.fireworksKeySet,
        texts: t.fireworksKey,
        placeholder: 'fw_…',
        consoleUrl: FIREWORKS_CONSOLE_URL,
        save: (key) => window.yap.saveFireworksKey(key),
        clear: () => window.yap.clearFireworksKey(),
      }}
    />
  );
}

function ApiKeyField({ provider, onState }: { provider: ProviderKey; onState: (next: AppState) => void }) {
  const t = useT();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const { busy, error, run, clearError } = useAction();
  const connected = provider.keySet && !replacing;

  const save = () =>
    run('save', async () => {
      const { result, state: next } = await provider.save(key);
      onState(next);
      if (!result.valid) {
        throw new Error(result.error ?? provider.texts.rejected);
      }
      setKey('');
      setReplacing(false);
    });

  if (connected) {
    return (
      <div className="key-field key-field-connected">
        <span className="key-field-status">
          <Icon name="key" size={16} />
          <span>{provider.texts.label}</span>
          <Chip tone="success" icon="check">
            {t.common.connected}
          </Chip>
        </span>
        <div className="key-field-actions">
          <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
            {t.common.replace}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            busy={busy === 'clear'}
            onClick={() => void run('clear', async () => onState(await provider.clear()))}
          >
            {t.common.remove}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="key-field">
      <form
        className="key-field-input"
        onSubmit={(event) => {
          event.preventDefault();
          if (key.trim()) void save();
        }}
      >
        <input
          type="password"
          className="input input-mono"
          placeholder={provider.placeholder}
          aria-label={provider.texts.label}
          value={key}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setKey(event.target.value);
            clearError();
          }}
        />
        <Button type="submit" variant="primary" busy={busy === 'save'} disabled={!key.trim()}>
          {provider.texts.verify}
        </Button>
        {replacing && (
          <Button variant="ghost" onClick={() => setReplacing(false)}>
            {t.common.cancel}
          </Button>
        )}
      </form>
      {error && <Notice tone="danger">{error}</Notice>}
      <button type="button" className="inline-link" onClick={() => void window.yap.openExternal(provider.consoleUrl)}>
        {provider.texts.getKey} <Icon name="external" size={12} />
      </button>
    </div>
  );
}
