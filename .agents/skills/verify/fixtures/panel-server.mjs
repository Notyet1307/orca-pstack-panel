const panel = await Bun.build({ entrypoints: ['src/panel.ts'], target: 'browser', format: 'esm', write: false })
if (!panel.success) throw new Error('Panel build failed')
const html = (await Bun.file('src/panel.html').text())
  .replace('<script type="module" src="./panel.ts"></script>', '<script src="./mock.js"></script><script type="module" src="./panel.js"></script>')
const script = String.raw`
const light = new URL(location).searchParams.get('theme') === 'light'
document.documentElement.classList.add(light ? 'light' : 'dark')
const colors = light
  ? { background:'#fbfbfa', foreground:'#202220', card:'#f0f1ee', border:'#c8ccc8', muted:'#e8ebe7', 'muted-foreground':'#4e5550', primary:'#295d47', 'primary-foreground':'#fff', destructive:'#9a2429', 'destructive-foreground':'#fff' }
  : { background:'#222625', foreground:'#eff3ef', card:'#2c312f', border:'#4d5854', muted:'#383e3b', 'muted-foreground':'#b8c3bd', primary:'#95cbae', 'primary-foreground':'#14251c', destructive:'#a6363c', 'destructive-foreground':'#fff' }
for (const [name,value] of Object.entries(colors)) document.documentElement.style.setProperty('--orca-' + name, value)
const listeners = new Map()
const head = '1e2f3a4b'.repeat(5)
const snapshot = { stream:'synthetic', revision:1, project:'demo', pinned:null, projects:[{key:'demo',label:'演示项目'}], availability:'ready',
  at:Date.now(), configuredReviewer:null, health:'unknown', metrics:'available', orchestration:'partial',
  slices:[{key:'slice',label:'演示工作树',main:false,head:head.slice(0,8),tier:'L3',stage:3,implementation:2,
    review:3,failures:3,verify:'pass',crossReview:'fail',decisions:1,report:null,unlockable:true}],
  members:[], timeline:[], decisions:[], alerts:[{slice:'slice',kind:'circuit'}] }
let current = null
window.proof = { prepared:0, cancelled:0, submitted:0 }
window.orca = { plugin: {
  on(name, fn) { listeners.set(name, fn) },
  async request(name, data) {
    if (name === 'swarm.get' || name === 'swarm.refresh') return structuredClone(snapshot)
    if (name === 'swarm.unlock.prepare' && data.key === 'slice' && data.revision === 1) {
      window.proof.prepared += 1
      current = 'synthetic-' + window.proof.prepared
      queueMicrotask(() => listeners.get('swarm.unlock.challenge')({token:current,key:'slice',
        project:'演示项目',worktree:'演示工作树',head,expiresAt:Date.now()+60000}))
      return 'armed'
    }
    if (name === 'swarm.unlock.cancel' && current === data.token) {
      current = null
      window.proof.cancelled += 1
      return 'cancelled'
    }
    if (name === 'swarm.unlock.confirm' && current === data.token && data.confirmed === true && data.reason === '演示理由已写明验证边界') {
      current = null
      window.proof.submitted += 1
      return 'done'
    }
    throw new Error('Unexpected fixture request')
  }
}}
`
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/') return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (path === '/panel.js') return new Response(panel.outputs[0], { headers: { 'content-type': 'text/javascript' } })
    if (path === '/mock.js') return new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
    if (path === '/panel.css') return new Response(Bun.file('src/panel.css'))
    return new Response(null, { status: 404 })
  }
})
console.log(server.url.href)
