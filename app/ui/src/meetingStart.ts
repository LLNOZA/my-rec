import { createStartNavigation } from "./startNavigation";
import { expandMeetingModal, navigate } from "./router";

export const meetingStart = createStartNavigation({
  current: () => location.hash,
  listen: (changed) => {
    const onHash = (e: HashChangeEvent) => changed(new URL(e.newURL).hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  },
  open: (id) => { expandMeetingModal(); navigate({ name: "meeting", id }); },
});
