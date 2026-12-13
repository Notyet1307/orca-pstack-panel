async function entry(name) {
  const result = await Bun.build({ entrypoints: [`src/${name}.ts`], target: 'browser', format: 'esm', write: false })
  if (!result.success) throw new Error(`Build failed for ${name}`)
  const html = (await Bun.file(`src/${name}.html`).text()).replace(
    `<script type="module" src="./${name}.ts"></script>`,
    `<script src="./mock.js"></script><script type="module" src="./${name}.js"></script>`
  )
  return { html, bundle: result.outputs[0] }
}
const [panel, canvas] = await Promise.all([entry('panel'), entry('swarm-canvas')])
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
  runs:[{id:'active',label:'演示运行',at:Date.now(),retired:false},{id:'retired',label:'历史运行',at:Date.now(),retired:true}],
  selectedRun:null, goal:null,
  tasks:[{id:'task',title:'验证 Swarm',summary:'演示任务正文',state:'running',members:['member'],dependsOn:[],at:Date.now(),completedAt:null}],
  threads:[{id:'thread',subject:'交付消息',posts:['post']}],
  board:[{id:'post',at:Date.now(),subject:'交付消息',body:'<img src=x onerror=alert(1)>',from:'@implementer',to:'@main',outcome:'succeeded'}],
  roster:[], graph:{nodes:[{id:'task',label:'验证 Swarm',kind:'task'}],edges:[],posts:[{id:'post',offsetMs:0}],spanMs:0},
  members:[], timeline:[], decisions:[], alerts:[{slice:'slice',kind:'circuit'}] }
let current = null
window.proof = { prepared:0, cancelled:0, submitted:0, opened:0, focused:0 }
window.orca = { plugin: {
  on(name, fn) { listeners.set(name, fn) },
  async request(name, data) {
    if (name === 'swarm.get' || name === 'swarm.refresh') return structuredClone(snapshot)
    if (name === 'swarm.openCanvas') {
      window.proof.opened += 1
      return { opened:true }
    }
    if (name === 'swarm.selectRun') {
      snapshot.selectedRun = data.runId
      snapshot.revision += 1
      snapshot.goal = data.runId === 'retired' ? '查看历史运行' : '验证运行选择'
      snapshot.roster = [{key:'member',slice:'slice',label:'演示工作树',role:'implementer',model:'gpt-6',state:'working',
        retired:data.runId === 'retired',jump:data.runId === 'retired' ? null : 'terminal'}]
      const result = structuredClone(snapshot)
      listeners.get('swarm.snapshot')(result)
      return result
    }
    if (name === 'swarm.focus' && data.revision === snapshot.revision && data.key === 'member') {
      window.proof.focused += 1
      return { result:'terminal' }
    }
    if (name === 'swarm.unlock.prepare' && data.key === 'slice' && data.revision === snapshot.revision) {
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
    if (path === '/' || path === '/canvas') return new Response(path === '/' ? panel.html : canvas.html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (path === '/panel.js' || path === '/swarm-canvas.js') return new Response(path === '/panel.js' ? panel.bundle : canvas.bundle, { headers: { 'content-type': 'text/javascript' } })
    if (path === '/mock.js') return new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
    if (path === '/panel.css') return new Response(Bun.file('src/panel.css'))
    return new Response(null, { status: 404 })
  }
})
console.log(server.url.href)
