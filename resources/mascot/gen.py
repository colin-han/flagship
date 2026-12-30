import math,subprocess
O='#2a1a1c';FUR='#8f5b3b';FURD='#74462c';CREAM='#f6e3c5';RED='#c8323a';REDD='#9f2530';GOLD='#f2b53c';GOLDD='#c98a1f';NAVY='#1f2f55';NAVYD='#162241';W='#fffaf0'
S=f'stroke="{O}" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"'
def P(d,f,extra=S): return f'<path d="{d}" fill="{f}" {extra}/>'
def C(x,y,r,f,e=S): return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{f}" {e}/>'
def E(x,y,a,b,f,e=S,t=''): return f'<ellipse cx="{x}" cy="{y}" rx="{a}" ry="{b}" fill="{f}" {e} {t}/>'
def L(d,c,w): return f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>'
def G(s,t): return f'<g transform="{t}">{s}</g>'
def bez(p,q,r,t): return tuple((1-t)**2*a+2*(1-t)*t*b+t*t*c for a,b,c in zip(p,q,r))
def arm(s,e,h):
    pt=lambda t:'%.1f %.1f'%bez(s,e,h,t)
    seg=lambda a,b:'M'+' L'.join(pt(a+(b-a)*i/14) for i in range(15))
    sl=seg(0,.70)
    dx,dy=h[0]-bez(s,e,h,.8)[0],h[1]-bez(s,e,h,.8)[1]
    n=math.hypot(dx,dy) or 1; ux,uy=dx/n,dy/n
    cx,cy=bez(s,e,h,.8); ang=math.degrees(math.atan2(uy,ux))
    cuff=f'<rect x="-11" y="-26" width="22" height="52" rx="8" fill="{GOLD}" {S} transform="translate({cx:.1f} {cy:.1f}) rotate({ang:.1f})"/>'
    wr=f'M{cx:.1f} {cy:.1f} L{h[0]} {h[1]}'
    return L(sl,O,50)+L(wr,O,36)+C(h[0],h[1],21,FUR)+L(wr,FUR,25)+L(sl,RED,38)+cuff
def scope(x,y,a,flip=1):
    s=f'''<rect x="0" y="-13" width="16" height="26" rx="5" fill="{NAVY}" {S}/>
<rect x="14" y="-14" width="48" height="28" rx="3" fill="{GOLD}" {S}/><rect x="60" y="-19" width="56" height="38" rx="4" fill="#2f7f86" {S}/>
<rect x="54" y="-20" width="13" height="40" rx="4" fill="{GOLD}" {S}/><rect x="112" y="-25" width="20" height="50" rx="6" fill="{GOLD}" {S}/>
<path d="M22 -7H48M74 -11H104" stroke="#fff" stroke-opacity=".55" stroke-width="5" stroke-linecap="round"/>'''
    return G(s,f'translate({x} {y}) rotate({a}) scale({flip} 1)')
def closed_scope(x,y,a):
    s=f'<rect x="-34" y="-15" width="18" height="30" rx="5" fill="{NAVY}" {S}/><rect x="-18" y="-19" width="44" height="38" rx="4" fill="#2f7f86" {S}/><rect x="22" y="-24" width="18" height="48" rx="6" fill="{GOLD}" {S}/>'
    return G(s,f'translate({x} {y}) rotate({a})')
def hat():
    s=P('M122 142 C104 104 126 82 158 92 C176 34 336 34 354 92 C386 82 408 104 390 142 C340 112 172 112 122 142Z',NAVY)
    s+=L('M131 128 C122 104 136 94 163 104 M349 104 C376 94 390 104 381 128',GOLD,7)
    s+=L('M134 131 C184 105 328 105 378 131',GOLD,8)
    # 旗帜徽记
    s+=L('M242 58V100',W,6)+f'<path d="M244 58 L278 67 L244 80Z" fill="{RED}" stroke="{W}" stroke-width="4" stroke-linejoin="round"/>'
    # 羽毛
    s=P('M338 78 C352 34 392 14 424 30 C420 66 388 90 346 92Z',W)+L('M350 84 C372 62 392 48 410 40','#cbbfae',4)+s
    return s
def head(eye='open',mouth='smile',rot=0,extra='',dy=0,dx=0):
    s=C(160,164,20,FURD)+C(352,164,20,FURD)
    s+=E(256,190,108,88,FUR)
    s+=E(256,226,74,47,CREAM,'')
    s+=E(178,218,15,9,'#e88a78','opacity=".6"')+E(334,218,15,9,'#e88a78','opacity=".6"')
    s+=L('M158 142 L354 166',O,8)   # 眼罩带
    # 眼睛（观者右侧），眼罩（左侧）
    s+=P('M186 156 L236 162 C238 192 224 206 208 204 C190 202 182 184 186 156Z','#26262e')
    if eye=='open': s+=E(304,182,15,19,O,'')+C(309,175,6,W,'')+C(299,190,3,W,'')
    if eye=='wide': s+=E(304,180,23,26,W)+C(304,182,11,O,'')+C(308,177,4,W,'')
    if eye=='happy': s+=L('M286 188 Q304 164 322 188',O,8)
    if eye=='sleep': s+=L('M286 180 Q304 198 322 180',O,8)
    if eye=='up': s+=E(304,180,20,22,W)+C(311,171,11,O,'')+C(314,167,4,W,'')
    if eye=='focus': s+=E(304,184,15,17,O,'')+C(309,178,5,W,'')+L('M284 160 L324 168',FURD,9)
    if eye=='wide': s+=L('M284 144 Q304 136 324 146',FURD,8)
    s+=P('M238 200 Q256 190 274 200 Q272 216 256 220 Q240 216 238 200Z',O,'')+E(250,202,6,3,'#fff','opacity=".5"')
    m={'smile':L('M256 220V228 M232 226 Q242 240 256 228 Q270 240 280 226',O,6),
       'open':P('M230 228 Q256 236 282 228 Q280 264 256 264 Q232 264 230 228Z','#7b1f2b')+E(256,255,14,8,'#f08a86',''),
       'o':E(256,244,12,14,'#7b1f2b'),
       'flat':L('M242 238 Q258 238 270 234',O,6),'grin':L('M234 228 Q252 246 276 230',O,6)}
    s+=m[mouth]
    s+=L('M190 226 L146 220 M192 238 L150 244 M322 226 L366 220 M320 238 L362 244',O,4)
    s+=hat()+extra
    return G(s,f'translate({dx} {dy}) rotate({rot} 256 262)')
def tail(up=0):
    return P('M300 392 C360 420 398 400 420 %d C446 %d 440 440 398 458 C356 474 316 456 288 432Z'%(360-up,340-up),FURD)
def legs(kind='stand'):
    if kind=='jump':
        l=[(214,424,18),(298,424,-18)]
    else: l=[(218,424,0),(294,424,0)]
    s=''
    for i,(x,y,r) in enumerate(l):
        sd=-1 if i==0 else 1
        b=f'<rect x="-20" y="-22" width="40" height="40" fill="{NAVY}" {S}/>'+P(f'M-23 10 H23 V38 C{23 if sd<0 else 48} 38 {23 if sd<0 else 48} 62 {23 if sd<0 else 42} 62 H{-23 if sd>0 else -42} C{-23 if sd>0 else -48} 62 {-23 if sd>0 else -48} 38 -23 38Z','#33272b')+f'<rect x="-27" y="4" width="54" height="14" rx="6" fill="#52404a" {S}/>'
        s+=G(b,f'translate({x} {y}) rotate({r})')
    return s
def body():
    s=P('M202 262 C178 300 164 360 158 418 Q206 438 256 430 Q306 438 354 418 C348 360 334 300 310 262Z',RED)
    s+=P('M226 262 C220 320 222 370 216 429 Q256 437 296 429 C290 370 292 320 286 262Z',W)
    s+=L('M226 268 C220 320 222 370 216 426 M286 268 C292 320 290 370 296 426',GOLD,7)
    s+=f'<path d="M172 352 Q256 372 340 352 L344 380 Q256 400 168 380Z" fill="#4a2f24" {S}/><rect x="234" y="354" width="44" height="40" rx="7" fill="{GOLD}" {S}/><rect x="247" y="366" width="18" height="16" rx="3" fill="#4a2f24"/>'
    s+=C(205,322,6,GOLD,f'stroke="{O}" stroke-width="3"')+C(307,322,6,GOLD,f'stroke="{O}" stroke-width="3"')
    s+=P('M228 272 L256 284 L284 272 L280 308 L256 296 L232 308Z','#2f7f86')
    return s
def ep(): return E(198,284,25,12,GOLD,S,'transform="rotate(-24 198 284)"')+E(314,284,25,12,GOLD,S,'transform="rotate(24 314 284)"')
LS=(196,298);RS=(316,298)
base=lambda k='stand',up=0: tail(up)+legs(k)+body()
def zz(): return ''.join(f'<text x="{x}" y="{y}" font-family="Arial Black,Arial" font-weight="900" font-size="{z}" fill="{NAVY}" stroke="{W}" stroke-width="6" paint-order="stroke">Z</text>' for x,y,z in[(396,238,34),(424,196,44),(456,146,54)])
def spark(x,y,c,r=0): return G(f'<path d="M0 -15 L4 -4 L15 0 L4 4 L0 15 L-4 4 L-15 0 L-4 -4Z" fill="{c}" {S.replace("6","4",1)}/>',f'translate({x} {y}) rotate({r})')
poses=[
('idle',base()+arm(LS,(140,350),(178,392))+head()+arm(RS,(376,340),(352,368))+'' ,),
]
P_={}
P_['idle']=base()+head()+arm(LS,(128,350),(176,378))+arm(RS,(392,310),(382,352))+scope(376,378,-74)+ep()
P_['lookout']=base(up=14)+head('none','grin',-4)+arm(LS,(120,350),(174,376))+scope(312,178,-12)+arm(RS,(424,290),(404,176))+ep()
P_['wave']=base(up=10)+arm(RS,(392,310),(382,352))+scope(376,378,-74)+head('happy','open',5)+arm(LS,(84,300),(92,196))+L('M50 168 Q40 190 48 212 M66 146 Q52 150 44 158',NAVY,7)+ep()
P_['point']=base()+head('focus','open',3)+arm(LS,(118,310),(130,352))+scope(134,378,-106)+arm(RS,(376,300),(446,258))+L('M452 254 L480 243',O,22)+L('M452 254 L480 243',FUR,12)+ep()
P_['think']=base()+arm(LS,(118,314),(130,356))+scope(134,382,-106)+head('up','flat',-6)+arm(RS,(404,356),(300,268))+ep()+''.join(C(x,y,r,W) for x,y,r in[(408,150,7),(432,122,11),(462,84,17)])
P_['celebrate']=G(base('jump',26)+arm(LS,(96,290),(88,172))+arm(RS,(420,290),(428,160))+scope(420,176,-68)+head('happy','open',0)+ep(),'translate(0 -4)')+spark(48,96,GOLD)+spark(132,44,'#2f7f86',20)+spark(40,250,RED,10)+spark(476,262,GOLD,15)
P_['alert']=base(up=30)+head('wide','o',0,dy=-6)+arm(LS,(112,330),(110,238))+arm(RS,(376,306),(392,362))+scope(384,352,38)+ep()+G(f'<path d="M-11 -44 H11 L6 10 H-6Z" fill="{RED}" {S}/>'+C(0,28,9,RED),'translate(446 120) rotate(12)')
P_['sleep']=base(up=-10)+head('sleep','flat',9,dy=10)+scope(196,366,-14)+arm(LS,(128,356),(212,364))+arm(RS,(384,376),(296,344))+ep()+zz()
order=['idle','lookout','wave','point','think','celebrate','alert','sleep']
def svg(w,h,s,bg=''): return f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{bg}{s}</svg>'
cells=''.join(f'<svg x="{i%4*512}" y="{i//4*512}" width="512" height="512" viewBox="0 0 512 512"><g id="{n}">{P_[n]}</g></svg>' for i,n in enumerate(order))
open('captain-otter-sprite.svg','w').write(svg(2048,1024,cells))
open('preview.svg','w').write(svg(2048,1024,cells,'<rect width="2048" height="1024" fill="#e4eef2"/><path d="M512 0V1024M1024 0V1024M1536 0V1024M0 512H2048" stroke="#b9ccd4" stroke-width="2"/>'))
for n in order: open(n+'.svg','w').write(svg(512,512,P_[n]))
for n in['captain-otter-sprite','preview']+order: subprocess.run(['rsvg-convert',n+'.svg','-o',n+'.png'],check=True)
