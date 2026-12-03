import { Info } from "lucide-react";
import { Panel } from "./App";

// License and credits. Third-party data SRTL ships is credited here, not on the pages that use it.
export function AboutSettingsPanel() {
  return (
    <Panel title="About SRTL Manager" icon={<Info size={18} />}>
      <div className="about-settings">
        <p>
          SRTL Manager is open source under the <a href="https://github.com/ramphex/SRTL-Manager/blob/main/LICENSE" target="_blank" rel="noreferrer">MIT License</a>.
          Source, releases and issues are on <a href="https://github.com/ramphex/SRTL-Manager" target="_blank" rel="noreferrer">GitHub</a>.
        </p>
        <h3>Third-party data</h3>
        <p>
          This product includes GeoLite2 data created by MaxMind, available from <a href="https://www.maxmind.com" target="_blank" rel="noreferrer">maxmind.com</a>, under the <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a> license.
          Now Playing uses it to show where clients are.
        </p>
      </div>
    </Panel>
  );
}
