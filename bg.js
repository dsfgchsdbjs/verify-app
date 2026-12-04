(function(){
  var c=document.createElement('canvas');c.id='bg';document.body.insertBefore(c,document.body.firstChild);
  var x=c.getContext('2d'),fs=16,cols=0,drops=[];
  var chars='アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン0123456789ABCDEF<>/\\{}[]#$%'.split('');
  function size(){
    c.width=window.innerWidth;c.height=window.innerHeight;
    cols=Math.ceil(c.width/fs);drops=[];
    for(var i=0;i<cols;i++)drops.push(Math.floor(Math.random()*c.height/fs));
    x.fillStyle='#080303';x.fillRect(0,0,c.width,c.height);
  }
  function draw(){
    if(document.hidden)return;
    x.fillStyle='rgba(8,3,3,0.09)';x.fillRect(0,0,c.width,c.height);
    x.font=fs+'px monospace';
    for(var i=0;i<cols;i++){
      var ch=chars[Math.floor(Math.random()*chars.length)];
      x.fillStyle=Math.random()>0.97?'#ffd6da':'#ff1744';
      x.fillText(ch,i*fs,drops[i]*fs);
      if(drops[i]*fs>c.height&&Math.random()>0.975)drops[i]=0;
      drops[i]++;
    }
  }
  size();window.addEventListener('resize',size);
  if(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches){for(var k=0;k<60;k++)draw();return}
  setInterval(draw,60);
})();
