import { useWinterVillageLocale } from '../useWinterVillageLocale';

/**
 * Why The Valley — value points for the Winter Village sales journey.
 */
export default function WinterVillageWhy() {
  const { why } = useWinterVillageLocale();

  return (
    <section className="wv-why" aria-labelledby="wv-why-heading">
      <div className="wv-why-inner">
        <div className="wv-why-head">
          <p className="wv-kicker">{why.eyebrow}</p>
          <h2 id="wv-why-heading" className="wv-display wv-display--sm">
            {why.headline}
          </h2>
          <p className="wv-lede">{why.copy}</p>
        </div>

        <ul className="wv-why-list">
          {why.points.map((point) => (
            <li key={point.title} className="wv-why-item">
              <h3 className="wv-why-title">{point.title}</h3>
              <p className="wv-why-copy">{point.copy}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
