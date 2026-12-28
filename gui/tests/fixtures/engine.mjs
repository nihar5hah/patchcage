// Synthetic protocol producer. Never invokes an engine, provider, server, or Docker.
const mode = process.argv[2]
if (mode === 'sleep') setInterval(() => {}, 1000)
else if (mode === 'flood') {
  for (let index = 0; index < 100; index++) {
    process.stdout.write('diagnostic '.repeat(2000) + '\n')
    process.stderr.write('stderr '.repeat(2000) + '\n')
  }
  console.log(JSON.stringify({ event_type: 'result', status: 'verified', marker: 'complete' }))
} else if (mode === 'environment') {
  console.log(JSON.stringify({ event_type: 'result', cwd: process.cwd(),
    unexpected: Object.keys(process.env).filter(key => /SYNTHETIC_PRIVATE|UNUSUAL_AUTH|PATCHCAGE_MODEL_API_KEY|ARTEX_API_TOKEN|ARTEX_ADMIN_PASSWORD/.test(key)) }))
} else throw new Error('Unknown fixture mode')
