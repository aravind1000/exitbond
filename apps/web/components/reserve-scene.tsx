import './continuity-scene.css';
import './reserve-scene.css';
import { SceneInteraction } from './scene-interaction';

/** Decorative reserve geometry; it does not represent balances or settlement. */
export function ReserveScene() {
  return (
    <SceneInteraction variant="reserve">
      <div className="continuity-scene__stage">
        <div className="continuity-scene__orbit">
          <div className="reserve-scene__world">
            <div className="reserve-scene__ring reserve-scene__ring--one" />
            <div className="reserve-scene__ring reserve-scene__ring--two" />
            <div className="reserve-scene__ring reserve-scene__ring--three" />
            <div className="reserve-scene__cube">
              <div className="reserve-scene__face reserve-scene__face--front">
                <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
                  <path d="M10 14V10a6 6 0 0 1 12 0v4" />
                  <rect x="6" y="14" width="20" height="14" rx="3" />
                  <path d="M16 19v4" />
                </svg>
              </div>
              <div className="reserve-scene__face reserve-scene__face--back" />
              <div className="reserve-scene__face reserve-scene__face--left" />
              <div className="reserve-scene__face reserve-scene__face--right" />
              <div className="reserve-scene__face reserve-scene__face--top" />
              <div className="reserve-scene__face reserve-scene__face--bottom" />
            </div>
          </div>
        </div>
      </div>
      <img className="continuity-scene__static" src="/reserve-static.svg" alt="" width="340" height="220" />
    </SceneInteraction>
  );
}
