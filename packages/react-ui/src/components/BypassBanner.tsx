import { ShieldAlert } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../context.js';
import { useComposerModel } from './composer/model.js';

/** Shown at the top of the conversation while the next run's tier is `grant` (full access). */
export function BypassBanner(): JSX.Element | null {
  const { t } = useUi();
  const { permission } = useComposerModel();
  if (permission !== 'grant') return null;
  return (
    <p className="uc-banner uc-bypass-banner" data-tone="err" role="status">
      <ShieldAlert aria-hidden />
      <span className="uc-banner-text">{t.grantBanner}</span>
    </p>
  );
}
