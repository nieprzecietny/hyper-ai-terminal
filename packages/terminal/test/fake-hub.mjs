// Hub stand-in in its own process (so a blocked test event loop cannot stall it).
// Usage: node fake-hub.mjs <pipePath> ; prints "listening", then one "line <bytes>" per envelope received.
import net from 'node:net';
const server = net.createServer((sock) => {
	let buf = '';
	sock.on('error', () => {});
	sock.on('data', (d) => {
		buf += d.toString('utf8');
		let i;
		while ((i = buf.indexOf('\n')) >= 0) {
			process.stdout.write(`line ${i}\n`);
			buf = buf.slice(i + 1);
		}
	});
});
server.listen(process.argv[2], () => process.stdout.write('listening\n'));
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
