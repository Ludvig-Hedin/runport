// A mail sink for the dashboard testbed: it speaks just enough SMTP for
// Appwrite to accept it, then throws every message away and logs a count.
// It has no outgoing connection of any kind, so it cannot deliver anything.
const port = Number(process.env.PORT ?? 2525);
let discarded = 0;

type Conn = { buf: string; data: boolean; authStep: number };
Bun.listen<Conn>({
  hostname: "0.0.0.0",
  port,
  socket: {
    open(s) {
      s.data = { buf: "", data: false, authStep: 0 };
      s.write("220 sink ready\r\n");
    },
    data(s, chunk) {
      s.data.buf += new TextDecoder().decode(chunk);
      if (s.data.data) {
        const end = s.data.buf.indexOf("\r\n.\r\n");
        if (end < 0) return;
        s.data.buf = s.data.buf.slice(end + 5);
        s.data.data = false;
        discarded += 1;
        console.log(JSON.stringify({ sink: "discarded", total: discarded }));
        s.write("250 discarded\r\n");
      }
      let nl: number;
      while (!s.data.data && (nl = s.data.buf.indexOf("\r\n")) >= 0) {
        const line = s.data.buf.slice(0, nl);
        s.data.buf = s.data.buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (s.data.authStep > 0) {
          s.data.authStep -= 1;
          s.write(s.data.authStep > 0 ? "334 UGFzc3dvcmQ6\r\n" : "235 ok\r\n");
        } else if (cmd === "EHLO") s.write("250-sink\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (cmd === "HELO") s.write("250 sink\r\n");
        else if (cmd === "AUTH") {
          if (/^AUTH LOGIN\s*$/i.test(line)) { s.data.authStep = 2; s.write("334 VXNlcm5hbWU6\r\n"); }
          else if (/^AUTH LOGIN /i.test(line)) { s.data.authStep = 1; s.write("334 UGFzc3dvcmQ6\r\n"); }
          else s.write("235 ok\r\n");
        } else if (cmd === "MAIL" || cmd === "RCPT" || cmd === "RSET" || cmd === "NOOP") s.write("250 ok\r\n");
        else if (cmd === "DATA") { s.data.data = true; s.write("354 go\r\n"); }
        else if (cmd === "QUIT") { s.write("221 bye\r\n"); s.end(); return; }
        else s.write("250 ok\r\n");
      }
    },
  },
});
console.log(JSON.stringify({ sink: "listening", port, total: discarded }));
