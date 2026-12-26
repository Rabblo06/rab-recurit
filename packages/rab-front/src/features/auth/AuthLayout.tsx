import BackgroundPaths from '../../shared/components/kokonut/BackgroundPaths';
import type { ReactNode } from 'react';
import { IconChevronLeft } from '@tabler/icons-react';
import AuthFloatingPaths from './AuthFloatingPaths';
import { AuthMark } from '../../shared/components/AuthMark';

function Brand() {
  return <div className="auth-brand"><AuthMark /><div><strong>Crewflow</strong><small>by The Adolphus</small></div></div>;
}

function WorkspacePreview({ animatedPaths = false }: { animatedPaths?: boolean }) {
  return <aside className="auth-promo">
    <div className="auth-paths-wrap">{animatedPaths ? <BackgroundPaths count={42} speed={0.55} spread={1.2} angle={-8} interactive={false} children={null} /> : <><AuthFloatingPaths position={1} /><AuthFloatingPaths position={-1} /></>}</div>
    <Brand />
    <div className="auth-promo-copy"><h2>Good people. <em>Great workdays.</em></h2><p>Bring your team, shifts and venues together in one beautifully organised workspace.</p><p className="auth-promo-kicker">LESS ADMIN. MORE MOMENTUM.<span aria-hidden="true" />CREWFLOW</p></div>
  </aside>;
}

/** Composition only: callers continue to own their existing forms, mutations and navigation. */
export default function AuthLayout({ children, variant = 'signin', onBack, animatedPaths = false }: { children: ReactNode; variant?: 'signin' | 'onboarding'; onBack?: () => void; animatedPaths?: boolean }) {
  const onboarding = variant === 'onboarding';
  return <main className={`auth-page${onboarding ? ' auth-page--onboarding' : ''}`}>
    {onboarding ? <div className="auth-onboarding-pattern" aria-hidden="true" /> : <WorkspacePreview animatedPaths={animatedPaths} />}
    <section className="auth-form-side"><div className="auth-form-card">
      {onboarding ? <header className="auth-onboarding-header">{onBack && <button type="button" className="auth-header-back" aria-label="Back to sign in" title="Back to sign in" onClick={onBack}><IconChevronLeft size={16} /></button>}<Brand /></header> : <AuthMark />}{children}
    </div></section>
  </main>;
}
