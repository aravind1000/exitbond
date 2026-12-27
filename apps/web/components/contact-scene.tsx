import './continuity-scene.css';
import './contact-scene.css';
import { SceneInteraction } from './scene-interaction';

/** Decorative correspondence geometry; no message or delivery state is shown. */
export function ContactScene() {
  return (
    <SceneInteraction variant="contact">
      <div className="continuity-scene__stage">
        <div className="continuity-scene__orbit">
          <div className="contact-scene__world">
            <div className="contact-scene__tile contact-scene__tile--rear">
              <span />
            </div>
            <div className="contact-scene__tile contact-scene__tile--front">
              <span />
            </div>
            <div className="contact-scene__envelope">
              <div className="contact-scene__envelope-back" />
              <div className="contact-scene__envelope-flap" />
              <div className="contact-scene__envelope-front" />
              <div className="contact-scene__envelope-seal" />
            </div>
          </div>
        </div>
      </div>
      <img className="continuity-scene__static" src="/contact-static.svg" alt="" width="340" height="240" />
    </SceneInteraction>
  );
}
