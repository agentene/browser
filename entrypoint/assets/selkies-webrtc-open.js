// Inlined by nginx.sh in the WebRTC client at the data channel open call.
// Keep this expression safe for a single-quoted nginx sub_filter string.
((client) => {
  const video = document.querySelector("video#stream");
  const channel = client._send_channel;
  if (!channel || !video || video.videoWidth) return client.ondatachannelopen();

  const ready = () => {
    clearTimeout(timer);
    video.removeEventListener("loadedmetadata", ready);
    if (channel === client._send_channel && channel.readyState === "open") client.ondatachannelopen?.();
  };
  // A viewer can connect with video paused or disabled.
  const timer = setTimeout(ready, 1500);
  video.addEventListener("loadedmetadata", ready);
})(this)
