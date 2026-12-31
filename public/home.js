// The eye on the homepage tells the visitor's own time.
const hour = document.querySelector(".hh");
const minute = document.querySelector(".mh");
function tick() {
  const now = new Date();
  const m = now.getMinutes();
  hour.setAttribute("transform", `rotate(${(now.getHours() % 12) * 30 + m / 2} 27 19)`);
  minute.setAttribute("transform", `rotate(${m * 6} 27 19)`);
  setTimeout(tick, 60_000 - (now % 60_000));
}
tick();
