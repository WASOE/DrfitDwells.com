import { useLocation } from 'react-router-dom';
import { MessageCircle } from 'lucide-react';
import Seo from '../../components/Seo';
import { GuideSection } from './ValleyGuestGuideLayout';
import { getLanguageFromPath } from '../../utils/localizedRoutes';
import winterPreparation from '@shared/valley/winterPreparation.json';
import './PublicArrivalGuide.css';
import './ValleyGuestGuide.css';
import '../the-valley/the-valley.css';

const EYEBROW = {
  en: 'Drift & Dwells guest guide',
  bg: 'Наръчник за гости на Drift & Dwells'
};

/**
 * Winter preparation for guests who have booked The Valley.
 * Reached only from post-booking emails and stay guides: noindex, not in the
 * sitemap or prerender registry, and not linked from any public page.
 */
export default function ValleyWinterGuide() {
  const { pathname } = useLocation();
  const language = getLanguageFromPath(pathname);
  const copy = winterPreparation.guide[language];
  const otherLanguage = language === 'bg' ? 'en' : 'bg';

  return (
    <div className="public-guide-shell valley-guest-guide min-h-screen" lang={language}>
      <Seo
        title={copy.seoTitle}
        description={copy.lead}
        canonicalPath={winterPreparation.guidePath}
        noindex
      />
      <div className="public-guide-container valley-container valley-guest-guide__container">
        <header className="public-guide-hero">
          <p className="public-guide-eyebrow valley-label">{EYEBROW[language]}</p>
          <h1 className="public-guide-title valley-h2">{copy.title}</h1>
          <p className="public-guide-subtitle valley-intro">{copy.lead}</p>
          <p className="public-guide-offline-note">
            <a href={winterPreparation.guidePaths[otherLanguage]} hrefLang={otherLanguage} lang={otherLanguage}>
              {copy.otherLanguageLabel}
            </a>
          </p>
        </header>

        <nav className="valley-guest-guide__toc" aria-label={copy.title}>
          {copy.sections.map((section) => (
            <a key={section.id} href={`#${section.id}`}>{section.heading}</a>
          ))}
        </nav>

        <div className="valley-guest-guide__body">
          {copy.sections.map((section) => (
            <GuideSection key={section.id} id={section.id} title={section.heading}>
              {section.body?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
              {section.items ? (
                <ul>
                  {section.items.map((item) => <li key={item}>{item}</li>)}
                </ul>
              ) : null}
            </GuideSection>
          ))}

          <section className="valley-guest-guide__section" id="contact">
            <p>{copy.contactLead}</p>
            <div className="valley-guest-guide__action-row">
              <a
                className="valley-guest-guide__action valley-guest-guide__action--primary"
                href={winterPreparation.whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <MessageCircle size={16} strokeWidth={1.75} className="valley-guest-guide__action-icon" aria-hidden />
                <span className="valley-guest-guide__action-label">{copy.contactCta}</span>
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
