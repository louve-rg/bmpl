import { Header } from '../landing/Header';
import { Footer } from '../landing/Footer';
import { Alert, Breadcrumbs } from '../ui';
import {
  LEGAL_PLACEHOLDER_NOTICE,
  LEGAL_PLACEHOLDER_CREATED,
  LEGAL_SECTION_PLACEHOLDER,
  type LegalSection,
} from '../../lib/legal-placeholder';

/** Shared shell for /terms and /privacy: headings and structure only, see lib/legal-placeholder.ts. */
export function LegalPage({ title, sections }: { title: string; sections: LegalSection[] }) {
  return (
    <>
      <Header />
      <main className="bg-slate-50 pb-20">
        <div className="container-bmpl max-w-3xl py-8">
          <Breadcrumbs items={[{ label: 'Home', href: '/' }, { label: title }]} className="mb-3" />
          <h1 className="text-3xl font-bold text-belize-navy">{title}</h1>
          <p className="mt-2 text-sm text-slate-500">Placeholder structure created: {LEGAL_PLACEHOLDER_CREATED}</p>
          <Alert tone="warning" className="mt-4">
            {LEGAL_PLACEHOLDER_NOTICE}
          </Alert>
          <nav aria-label="Sections" className="mt-6">
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              {sections.map((s) => (
                <li key={s.id}>
                  <a href={`#${s.id}`} className="text-belize-blue hover:underline">
                    {s.heading}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
          <div className="mt-8 space-y-8">
            {sections.map((s, i) => (
              <section key={s.id} id={s.id} aria-labelledby={`${s.id}-h`}>
                <h2 id={`${s.id}-h`} className="text-xl font-semibold text-belize-navy">
                  {i + 1}. {s.heading}
                </h2>
                <p className="mt-2 text-slate-600">{LEGAL_SECTION_PLACEHOLDER}</p>
              </section>
            ))}
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
