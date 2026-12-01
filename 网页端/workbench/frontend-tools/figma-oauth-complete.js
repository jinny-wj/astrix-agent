const connected=new URLSearchParams(location.search).get('figma_auth')==='connected';
document.getElementById('title').textContent=connected?'Figma 文件授权已连接':'Figma 文件授权尚未完成';
document.getElementById('message').textContent=connected?'可以返回 Astrix，文件授权状态会自动更新。':'请返回 Astrix 重试文件授权。';
document.getElementById('close').onclick=()=>window.close();
if(connected)setTimeout(()=>window.close(),1200);
