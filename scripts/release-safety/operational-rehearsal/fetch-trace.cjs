const original = global.fetch;
global.fetch = async (...args) => {
  try { return await original(...args); }
  catch (error) {
    process.stderr.write(`[rehearsal-fetch] ${args[0]} ${error.stack} cause=${error.cause?.stack}\n`);
    throw error;
  }
};
