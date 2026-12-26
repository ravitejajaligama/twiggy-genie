/** Speech in and out through the browser. Chrome, Edge and Safari support it; elsewhere the buttons are hidden. */
const Recognition = (globalThis as any).SpeechRecognition ?? (globalThis as any).webkitSpeechRecognition;
export const canListen = Boolean(Recognition);
export const canSpeak = "speechSynthesis" in globalThis;

export function listen(onText: (text: string, final: boolean) => void, onEnd: (error?: string) => void): () => void {
  if (canSpeak) speechSynthesis.cancel(); // or the microphone would hear Genie
  const recognition = new Recognition();
  recognition.lang = "en-IN"; // Indian English copes with Hinglish and keeps Latin script
  recognition.interimResults = true;
  let problem: string | undefined;
  recognition.onresult = (e: any) => {
    const parts = [...e.results] as any[]; // Chrome splits a sentence while it is still listening
    onText(parts.map((p) => p[0].transcript).join("").replace(/\s+/g, " ").trim(), parts.every((p) => p.isFinal));
  };
  recognition.onerror = (e: any) => { if (e.error !== "no-speech" && e.error !== "aborted") problem = e.error === "not-allowed" ? "Microphone access is blocked for this site." : "I couldn't hear you. Try again."; };
  recognition.onend = () => onEnd(problem);
  recognition.start();
  return () => recognition.stop();
}

export function speak(text: string) {
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text.replace(/₹\s?/g, "rupees ").replace(/[*_#]/g, "").replace(/^- /gm, ""));
  utterance.lang = "en-IN";
  speechSynthesis.speak(utterance);
}
