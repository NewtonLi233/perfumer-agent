let language='en';const opened=performance.now();
function paint(){const seconds=Math.floor((performance.now()-opened)/1000);document.documentElement.lang=language;document.getElementById('startup-status').textContent=PerfumerI18n.t('opening',language)+(seconds>=3?' '+seconds+'s':'');document.querySelector('.hint').textContent=PerfumerI18n.t(seconds>=8?'openingFirst':'openingHint',language);}
window.perfumerDesktop.getLanguage().then(s=>{language=s.language;paint();});window.perfumerDesktop.onLanguage(s=>{language=s.language;paint();});setInterval(paint,1000);paint();
