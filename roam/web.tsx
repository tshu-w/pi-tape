// The memory plugin's page: a Dream notice drawn in the transcript as its one line.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { ErrorLine } from "@earendil-works/pi-roam/v1/web";
import { type EntryRendererProps, entryRenderer } from "@earendil-works/pi-roam/v1/web/transcript";
import { DreamNotice, type DreamNoticeData } from "./contract.ts";

function Notice({ entry }: EntryRendererProps<DreamNoticeData>) {
	return entry.data.failed ? <ErrorLine text={entry.data.text} /> : <p>{entry.data.text}</p>;
}

export default defineFacet((_host, self) => {
	entryRenderer(self, DreamNotice, Notice);
});
