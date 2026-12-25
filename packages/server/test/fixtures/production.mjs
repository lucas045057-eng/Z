// Windows child.kill('SIGTERM') forcibly exits without running the shutdown
// handler. Closing the parent's IPC channel lets the real entry point drain.
process.once('disconnect', () => process.emit('SIGTERM'));
await import('../../dist/index.js');
