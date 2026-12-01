const messages = {
  en: {
    title: 'Connect qwen-audio-agent', heading: 'Connect to Gateway',
    ready: 'Ready to connect this browser.', connect: 'Connect',
    invalid: 'This connection code is invalid.', connecting: 'Connecting…', failed: 'Connection failed',
  },
  ko: {
    title: 'qwen-audio-agent 연결', heading: '게이트웨이 연결',
    ready: '이 브라우저를 게이트웨이에 연결할 수 있습니다.', connect: '연결',
    invalid: '유효하지 않은 연결 코드입니다.', connecting: '연결 중…', failed: '연결에 실패했습니다.',
  },
  zh: {
    title: '连接 qwen-audio-agent', heading: '连接网关',
    ready: '此浏览器已准备好连接。', connect: '连接',
    invalid: '连接码无效。', connecting: '正在连接…', failed: '连接失败',
  },
}

export function gatewayBrowserPairingPage(language) {
  const locale = Object.hasOwn(messages, language) ? language : 'en'
  const text = messages[locale]
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${text.title}</title>
  <style>
    :root{font:16px/1.5 system-ui,sans-serif;color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}.card{width:min(32rem,calc(100% - 3rem));padding:2rem;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:1.25rem;box-shadow:0 1rem 3rem color-mix(in srgb,CanvasText 10%,transparent)}h1{margin:0 0 .75rem;font-size:1.4rem}p{margin:.5rem 0;color:color-mix(in srgb,CanvasText 72%,transparent)}button{margin-top:1rem;padding:.7rem 1rem;border:0;border-radius:.75rem;background:#1677ff;color:white;font:inherit;font-weight:600}button:disabled{opacity:.5}.error{color:#d33}</style>
</head>
<body><main class="card"><h1>${text.heading}</h1><p id="status">${text.ready}</p><button id="connect">${text.connect}</button></main>
<script>
const statusNode=document.querySelector('#status')
const button=document.querySelector('#connect')
const fragment=decodeURIComponent(location.hash.slice(1))
const direct=fragment.startsWith('d.')
const secret=direct?fragment.slice(2):fragment
if(!secret){
  statusNode.textContent=${JSON.stringify(text.invalid)}
  statusNode.className='error'
  button.disabled=true
}
button.addEventListener('click',async()=>{
  button.disabled=true
  statusNode.textContent=${JSON.stringify(text.connecting)}
  try{
    const response=await fetch(direct?'/api/access/session':'/api/access/pair',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(direct?{token:secret}:{code:secret,device:{type:'web',label:'Remote WebUI'}})
    })
    const body=await response.json().catch(()=>({}))
    if(!response.ok)throw new Error(body.error||${JSON.stringify(text.failed)})
    history.replaceState(null,'',location.pathname)
    location.replace('/')
  }catch(error){
    statusNode.textContent=error.message
    statusNode.className='error'
    button.disabled=false
  }
})
</script></body></html>`
}
