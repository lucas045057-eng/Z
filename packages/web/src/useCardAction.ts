import { useState } from 'react';
import { errorText } from './api';

export function useCardAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function execute(action: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPending(false);
    }
  }

  return { pending, error, execute };
}
