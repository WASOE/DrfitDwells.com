import { useWinterVillageLocale } from '../useWinterVillageLocale';
import WinterVillageImage from './WinterVillageImage';

/**
 * Committed Winter Village facilities for 2026/27.
 * Replaces the former founding / preparation section.
 */
export default function WinterVillageFacilities() {
  const { facilities } = useWinterVillageLocale();

  return (
    <section className="wv-founding wv-on-dark" aria-labelledby="wv-facilities-heading">
      <div className="wv-founding-inner">
        <div className="wv-founding-head">
          <p className="wv-kicker">{facilities.eyebrow}</p>
          <h2 id="wv-facilities-heading" className="wv-display">
            {facilities.headline}
          </h2>
          <p className="wv-lede">{facilities.copy}</p>
        </div>

        <ol className="wv-founding-list">
          {facilities.items.map((item, index) => (
            <li key={item.title} className="wv-founding-item">
              <span className="wv-founding-num" aria-hidden="true">
                {String(index + 1).padStart(2, '0')}
              </span>
              <div>
                <h3 className="wv-founding-title">{item.title}</h3>
                <p className="wv-founding-status">{item.copy}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>

      <div className="wv-founding-media wv-shell">
        <WinterVillageImage
          slot="preparePlate"
          sizes="(min-width: 900px) 78vw, 100vw"
        />
      </div>
    </section>
  );
}
