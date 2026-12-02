import { useSessions } from '@uncage/react';
import { SquarePen } from 'lucide-react';
import type { JSX } from 'react';
import { cx, useUi } from '../context.js';

export interface SessionSidebarProps {
  /** Highlighted session; defaults to the selected session. */
  activeId?: string;
  /** Defaults to selecting the session. */
  onSelect?(id: string): void;
  /** Defaults to clearing the selection (a new session starts with the next prompt). */
  onNew?(): void;
}

/** Session list on the warm secondary surface: "New session", then title + relative time rows, newest first. */
export function SessionSidebar(props: SessionSidebarProps): JSX.Element {
  const { t } = useUi();
  const { sessions, current, select, loading } = useSessions();
  const activeId = 'activeId' in props ? props.activeId : current;
  const onSelect = props.onSelect ?? ((id: string) => select(id));
  const onNew = props.onNew ?? (() => select(undefined));
  const now = Date.now();
  const list = [...sessions].reverse();

  return (
    <aside className="uc-sidebar" aria-label={t.sessions}>
      <button type="button" className="uc-nav-item uc-nav-new" onClick={onNew}>
        <SquarePen aria-hidden />
        <span className="uc-nav-label">{t.newSession}</span>
      </button>
      <p className="uc-sidebar-label">{t.sessions}</p>
      <nav className="uc-sidebar-scroll" aria-label={t.sessionListLabel}>
        {list.length === 0 && !loading ? (
          <p className="uc-sidebar-empty">{t.noSessions}</p>
        ) : (
          <ul className="uc-session-list">
            {list.map((s) => {
              const active = s.id === activeId;
              const title = s.title ?? t.untitled;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className={cx('uc-nav-item', active && 'uc-nav-active')}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onSelect(s.id)}
                  >
                    <span className="uc-nav-label" title={title}>
                      {title}
                    </span>
                    <span className="uc-nav-meta">{t.ago(now - Date.parse(s.createdAt))}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </nav>
    </aside>
  );
}
