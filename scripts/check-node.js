const major = Number(process.versions.node.split(".")[0]);

if (major !== 24) {
  console.error(
    `job-sniffer-boi needs Node 24, but this shell runs ${process.version}. Run \`nvm use\` (reads .nvmrc) and try again.`,
  );
  process.exit(1);
}
