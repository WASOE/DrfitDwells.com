import { Fragment, useMemo } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'framer-motion';
import Seo from '../../components/Seo';
import { buildHreflangAlternates } from '../../utils/localizedRoutes';
import forestEn from '../../content/seo-pages/en/01-forest-cabin-for-two.md?raw';
import forestBg from '../../content/seo-pages/bg/01-forest-cabin-for-two.md?raw';
import romanticEn from '../../content/seo-pages/en/02-romantic-mountain-getaway.md?raw';
import romanticBg from '../../content/seo-pages/bg/02-romantic-mountain-getaway.md?raw';
import rhodopesEn from '../../content/seo-pages/en/03-rhodope-mountain-cabins.md?raw';
import rhodopesBg from '../../content/seo-pages/bg/03-rhodope-mountain-cabins.md?raw';
import aFrameEn from '../../content/seo-pages/en/04-a-frame-cabins.md?raw';
import aFrameBg from '../../content/seo-pages/bg/04-a-frame-cabins.md?raw';
import teamEn from '../../content/seo-pages/en/05-team-building-overnight.md?raw';
import teamBg from '../../content/seo-pages/bg/05-team-building-overnight.md?raw';
import banskoEn from '../../content/seo-pages/en/06-romantic-cabin-near-bansko.md?raw';
import banskoBg from '../../content/seo-pages/bg/06-romantic-cabin-near-bansko.md?raw';
import './commercial-seo-landing.css';

const CONTENT = {
  forest: { en: forestEn, bg: forestBg }, romantic: { en: romanticEn, bg: romanticBg },
  rhodopes: { en: rhodopesEn, bg: rhodopesBg }, aFrame: { en: aFrameEn, bg: aFrameBg },
  team: { en: teamEn, bg: teamBg }, bansko: { en: banskoEn, bg: banskoBg }
};

const PAGE_CONFIG = {
  forest: { canonical: '/forest-cabin-for-two-bulgaria', image: '/uploads/Videos/The-cabin-header.winter-poster.jpg', imageAlt: { en: 'A secluded forest cabin for two near Bachevo', bg: 'Усамотена горска къщичка за двама край Бачево' } },
  romantic: { canonical: '/romantic-mountain-getaway-bulgaria', image: '/uploads/The%20Valley/Lux-cabin-exterior-watermark-remover-20260113071503.jpg', imageAlt: { en: 'A private mountain cabin for a romantic getaway', bg: 'Самостоятелна планинска къщичка за романтична почивка' } },
  rhodopes: { canonical: '/rhodope-mountain-cabins', image: '/uploads/The%20Valley/WhatsApp%20Image%202025-10-17%20at%2010.20.23%20AM.jpeg', imageAlt: { en: 'The Stone House and A-frame cabins in the Rhodopes', bg: 'Каменната къща и A-frame къщичките в Родопите' } },
  aFrame: { canonical: '/a-frame-cabins-bulgaria', image: '/uploads/Content%20website/SKy-view-Aframe.jpg', imageAlt: { en: 'A-frame cabins at The Valley in the Rhodope Mountains', bg: 'A-frame къщички в The Valley в Родопите' } },
  team: { canonical: '/retreat-venue-bulgaria', image: '/uploads/The%20Valley/WhatsApp%20Image%202025-10-17%20at%2010.20.23%20AM.jpeg', imageAlt: { en: 'The Stone House and A-frames in the mountain setting', bg: 'Каменната къща и A-frame къщичките в планината' } },
  bansko: { canonical: '/romantic-cabin-near-bansko', image: '/uploads/The%20Valley/Lux-cabin-exterior-1768207498-98737209.jpg', imageAlt: { en: 'A romantic mountain cabin near Bansko', bg: 'Романтична планинска къщичка край Банско' } }
};

const slugify = (value) => value.toLocaleLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/(^-|-$)/g, '');

function parseDocument(raw) {
  const [, frontmatter = '', body = raw] = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) || [];
  const meta = Object.fromEntries(frontmatter.split('\n').filter(Boolean).map((line) => {
    const separator = line.indexOf(':');
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  }));
  const blocks = body.trim().split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const title = blocks.shift()?.replace(/^#\s+/, '') || '';
  const intro = [];
  const sections = [];
  let current = null;
  blocks.forEach((block) => {
    if (block.startsWith('## ')) {
      current = { title: block.replace(/^##\s+/, ''), blocks: [] };
      sections.push(current);
    } else if (current) current.blocks.push(block);
    else intro.push(block);
  });
  return { meta, title, intro, sections };
}

function InlineMarkdown({ children }) {
  return String(children).split(/(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*)/g).map((token, index) => {
    const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link) return <Link key={`${link[2]}-${index}`} to={link[2]}>{link[1]}</Link>;
    if (token.startsWith('**') && token.endsWith('**')) return <strong key={index}>{token.slice(2, -2)}</strong>;
    return <Fragment key={index}>{token}</Fragment>;
  });
}

function MarkdownBlock({ block }) {
  if (block.startsWith('### ')) return <h3><InlineMarkdown>{block.slice(4)}</InlineMarkdown></h3>;
  const onlyLink = block.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
  if (onlyLink) return <Link className="commercial-seo-text-link" to={onlyLink[2]}>{onlyLink[1]} <span aria-hidden="true">→</span></Link>;
  return <p><InlineMarkdown>{block.replace(/\n/g, ' ')}</InlineMarkdown></p>;
}

export default function CommercialSeoLanding({ page }) {
  const { pathname } = useLocation();
  const locale = pathname.startsWith('/bg/') ? 'bg' : 'en';
  const config = PAGE_CONFIG[page];
  const document = useMemo(() => parseDocument(CONTENT[page][locale]), [page, locale]);
  const heroCta = document.intro.find((block) => /^\[[^\]]+\]\([^)]+\)$/.test(block))
    || document.sections.flatMap((section) => section.blocks).find((block) => /^\[[^\]]+\]\([^)]+\)$/.test(block));
  const heroCopy = document.intro.filter((block) => block !== heroCta);
  const ctaMatch = heroCta?.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
  const guideLabel = locale === 'bg' ? 'В този гид' : 'In this guide';

  return <>
    <Seo title={document.meta.seo_title} description={document.meta.meta_description} canonicalPath={config.canonical} ogImage={config.image} hreflangAlternates={buildHreflangAlternates(config.canonical)} />
    <main className="commercial-seo-page">
      <header className="commercial-seo-hero">
        <div className="commercial-seo-shell commercial-seo-hero-grid">
          <motion.div className="commercial-seo-hero-copy" initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.55 }}>
            <p className="commercial-seo-eyebrow">Drift &amp; Dwells · {page === 'team' ? 'The Valley' : (locale === 'bg' ? 'България' : 'Bulgaria')}</p>
            <h1>{document.title}</h1>
            {heroCopy.slice(0, 2).map((block) => <p key={block}>{block}</p>)}
            {ctaMatch && <Link className="commercial-seo-primary-cta" to={ctaMatch[2]}>{ctaMatch[1]}</Link>}
          </motion.div>
          <motion.figure className="commercial-seo-hero-media" initial={{ opacity: 0, scale: 0.985 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.65, delay: 0.08 }}>
            <img src={config.image} alt={config.imageAlt[locale]} />
            <figcaption>{config.imageAlt[locale]}</figcaption>
          </motion.figure>
        </div>
      </header>
      <div className="commercial-seo-shell commercial-seo-article-grid">
        <aside className="commercial-seo-toc" aria-label={guideLabel}>
          <p>{guideLabel}</p>
          <ol>{document.sections.map((section) => <li key={section.title}><a href={`#${slugify(section.title)}`}>{section.title}</a></li>)}</ol>
        </aside>
        <article className="commercial-seo-article">
          {heroCopy.slice(2).map((block) => <MarkdownBlock key={block} block={block} />)}
          {document.sections.map((section, index) => <section id={slugify(section.title)} key={section.title}>
            <span className="commercial-seo-section-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <h2>{section.title}</h2>
            {section.blocks.map((block, blockIndex) => <MarkdownBlock key={`${blockIndex}-${block}`} block={block} />)}
          </section>)}
        </article>
      </div>
    </main>
  </>;
}
