import './continuity-scene.css';
import { SceneInteraction } from './scene-interaction';

/** Decorative blockchain geometry, never a visualization of live settlement activity. */
export function ContinuityScene() {
  return (
    <SceneInteraction>
      <div className="continuity-scene__stage">
        <div className="continuity-scene__ground" />
        <div className="continuity-scene__orbit">
          <div className="blockchain-world">
            <div className="blockchain-world__floor">
              <span />
            </div>
            <div className="blockchain-chain">
              {['first', 'second'].map((position) => (
                <div className={`blockchain-link blockchain-link--${position}`} key={position}>
                  <span className="blockchain-link__rail" />
                  <span className="blockchain-link__signal" />
                </div>
              ))}
              {['linked', 'locked', 'stored'].map((motif) => (
                <div className={`blockchain-block blockchain-block--${motif}`} key={motif}>
                  <div className="blockchain-block__face blockchain-block__face--front">
                    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
                      {motif === 'linked' ? (
                        <>
                          <rect x="4" y="11" width="15" height="10" rx="5" />
                          <rect x="13" y="11" width="15" height="10" rx="5" />
                        </>
                      ) : motif === 'locked' ? (
                        <>
                          <path d="M10 14V10a6 6 0 0 1 12 0v4" />
                          <rect x="6" y="14" width="20" height="14" rx="3" />
                          <path d="M16 19v4" />
                        </>
                      ) : (
                        <>
                          <path d="m16 5 12 6-12 6-12-6 12-6Z" />
                          <path d="m4 17 12 6 12-6M4 23l12 6 12-6" />
                        </>
                      )}
                    </svg>
                  </div>
                  <div className="blockchain-block__face blockchain-block__face--back" />
                  <div className="blockchain-block__face blockchain-block__face--left" />
                  <div className="blockchain-block__face blockchain-block__face--right" />
                  <div className="blockchain-block__face blockchain-block__face--top">
                    <span className="blockchain-block__inlay" />
                  </div>
                  <div className="blockchain-block__face blockchain-block__face--bottom" />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      <img
        className="continuity-scene__static"
        src="/continuity-static.svg"
        alt=""
        width="560"
        height="480"
      />
    </SceneInteraction>
  );
}
