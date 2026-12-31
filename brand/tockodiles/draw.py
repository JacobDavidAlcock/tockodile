"""Draws the Tockodiles: one long crocodile, bent into different gestures.

Each part (body, head, limbs) is a solid shape. The parts are merged into one
outline and the joins are rounded, so there are no seams. The head is the logo's
own geometry. Needs Python 3 and shapely (pip install shapely). From the project root:
    python3 brand/tockodiles/draw.py brand/tockodiles
"""
import math,os,re,sys
from shapely.geometry import Point,Polygon,LineString,MultiPoint
from shapely.ops import unary_union as U
from shapely.affinity import translate as shift,rotate as spin
T={'on-dark':dict(skin='#A9DC4F',shade='#86BD3C',belly='#E2F2B8',line='#0B3225',mouth='#0B3225',tongue='#1F7A4D',claw='#FBF6E6',tag='#FFFFFF',ink='#0F3B2C',moon='#FBF6E6',water='#1F7A4D',water2='#3B9A66',wood='#175841',wood2='#1F7A4D',far='#6FA531',floor='#175841'),
   'on-light':dict(skin='#1F7A4D',shade='#155C39',belly='#A9DC4F',line='#0D2A20',mouth='#0D2A20',tongue='#1F7A4D',claw='#A9DC4F',tag='#FFFFFF',ink='#0D2A20',moon='#D5EDA5',water='#A9DC4F',water2='#D5EDA5',wood='#0F3B2C',wood2='#1F5A43',far='#124D31',floor='#D5EDA5')}
n1=lambda v:f'{v:.1f}'.rstrip('0').rstrip('.')
def pt(p):return f'{n1(p[0])} {n1(p[1])}'
def rot(p,a,o=(0,0)):
    a=math.radians(a);x,y=p[0]-o[0],p[1]-o[1]
    return (o[0]+x*math.cos(a)-y*math.sin(a),o[1]+x*math.sin(a)+y*math.cos(a))
def path(d,f,x=''):return f'<path d="{d}" fill="{f}"{x}/>'
def line(d,c,w,x=''):return f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{n1(w)}" stroke-linecap="round" stroke-linejoin="round"{x}/>'
def dot(x,y,r,f):return f'<circle cx="{n1(x)}" cy="{n1(y)}" r="{n1(r)}" fill="{f}"/>'
SKULL="M6 42V36C6 22 16 16 28 16h14c14 0 18 12 32 12h6c8 0 12 5 12 12v3H44c-8 0-8 6-16 8L14 52z"
JAWB="M24 58C12 58 6 50 6 41c4-6 14-9 22-5 6 4 6 13 16 13h48c0 5-4 9-10 9z"
CLOSED="M22 58C12 58 6 50 6 42V36C6 22 16 16 28 16h14c14 0 18 12 32 12h6c8 0 12 5 12 12v8c0 6-4 10-10 10z"
GRIN="M90.5 43h-4.500l-5 6-5-6-5 6-5-6-5 6-5-6-5 6-5-6h-7c-4 0-6-2-7-5"
UP="M86.500 42.500h-10.500l5.200 7.500zM76.500 42.500H66l5.200 7.500zM66.500 42.500H56l5.200 7.500zM56.500 42.500H46l5.200 7.500z"
DN="M81.500 49.500H71l5.200-7.500zM71.500 49.500H61l5.200-7.500zM61.500 49.500H51l5.200-7.500z"
def eye(c,h,m,mood,turn=0,flip=False):
    # The hands stay upright however the head turns, so the eye always tells the right time.
    o=f'<circle cx="27" cy="19" r="14.5" fill="{c["skin"]}"/>'
    if mood=='shut':return o+f'<circle cx="27" cy="19" r="10.5" fill="{c["shade"]}"/>'+line('M17.3 20c3 6 16.400 6 19.400 0',c['line'],3)
    fix=lambda a:(-a-turn if flip else a-turn)
    p=lambda a,l:(27+l*math.sin(math.radians(a)),19-l*math.cos(math.radians(a)))
    o+='<circle cx="27" cy="19" r="10.5" fill="#fff"/>'+line('M'+pt(p(fix(h%12*30+m/2),4.8))+'L27 19L'+pt(p(fix(m*6),7)),c['line'],3)
    lids={'open':None,'calm':(-4.5,0),'keen':(-5.2,14),'worried':(-5.6,-30),'happy':(5.2,0)}
    if lids.get(mood):
        y,tilt=lids[mood];R=10.8;x=math.sqrt(R*R-y*y)
        if mood=='happy':o+=f'<path fill="{c["shade"]}" d="M{n1(27-x)} {n1(19+y)}Q27 {n1(19+y-5)} {n1(27+x)} {n1(19+y)}A10.8 10.8 0 0 1 {n1(27-x)} {n1(19+y)}z"/>'
        else:o+=f'<path fill="{c["shade"]}" transform="rotate({tilt} 27 19)" d="M{n1(27-x)} {n1(19+y)}A10.8 10.8 0 0 1 {n1(27+x)} {n1(19+y)}z"/>'
    return o
def world(x,y,s,a,px,py):
    """Where head-space point px, py lands on the canvas."""
    p=rot(((px-27)*s,(py-37)*s),a);return (x+p[0],y+p[1])
def tag(c,x,y,a=0,icon='play',s=1,bad=False,hole=True):
    f='#B23A1E' if bad else c['tag'];k='#fff' if bad else c['ink']
    g=f'<g transform="translate({n1(x)} {n1(y)}) rotate({a}) scale({s})"><path d="M-38-34H44a10 10 0 0 1 10 10V24a10 10 0 0 1-10 10H-38L-62 12a16 16 0 0 1 0-24z" fill="{f}"'+(f' stroke="{c["ink"]}" stroke-width="0"' )+'/>'
    if hole:g+=f'<circle cx="-46" cy="0" r="6.500" fill="{k}"/>'
    g+={'play':path('M-6-15L20 0L-6 15z',k,f' stroke="{k}" stroke-width="6" stroke-linejoin="round"'),'tick':line('M-14 1L0 14L26-14',k,10),'bang':line('M8-17V3M8 17v.1',k,11),'none':'','back':path('M10-15L-16 0L10 15z',k,f' stroke="{k}" stroke-width="6" stroke-linejoin="round"')}[icon]
    return g+'</g>'
def waves(x0,x1,y,h,r=0,step=52,amp=9):
    n=round((x1-x0)/step);st=(x1-x0)/n
    d=f'M{n1(x0)} {n1(y)}q{n1(st/4)}-{amp} {n1(st/2)} 0t{n1(st/2)} 0'+f't{n1(st/2)} 0t{n1(st/2)} 0'*(n-1)
    return d+f'V{n1(y+h-r)}a{r} {r} 0 0 1-{r} {r}H{n1(x0+r)}a{r} {r} 0 0 1-{r}-{r}z'
def water(c,x1,y,h):return path(waves(0,x1,y-9,60),c['water2'])+path(waves(0,x1,y,h,14),c['water'])
def glints(c,L,w=6):return line(''.join(f'M{x} {y}h{l}' for x,y,l in L),c['water2'],w)
class Ribbon:
    """pts: curve from thin end to thick end. widths: [(t, half-width)]."""
    def __init__(s,pts,widths,side=1):
        L=[];s.side=side
        g=lambda i:pts[min(max(i,0),len(pts)-1)]
        for i in range(len(pts)-1):
            a,b,c,e=g(i-1),g(i),g(i+1),g(i+2)
            for k in range(60):
                u=k/60;L.append(tuple(.5*(2*b[j]+(c[j]-a[j])*u+(2*a[j]-5*b[j]+4*c[j]-e[j])*u*u+(3*b[j]-a[j]-3*c[j]+e[j])*u**3) for j in (0,1)))
        L.append(tuple(pts[-1]))
        D=[0]
        for a,b in zip(L,L[1:]):D.append(D[-1]+math.dist(a,b))
        s.len=D[-1];s.L=L;s.D=D;s.w=widths
    def at(s,t):
        d=max(0,min(1,t))*s.len;i=max(1,next((i for i,x in enumerate(s.D) if x>=d),len(s.D)-1))
        a,b=s.L[i-1],s.L[i];u=(d-s.D[i-1])/((s.D[i]-s.D[i-1]) or 1)
        lo,hi=s.L[max(0,i-9)],s.L[min(len(s.L)-1,i+9)];l=math.dist(lo,hi) or 1
        return (a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u),((hi[0]-lo[0])/l,(hi[1]-lo[1])/l)
    def width(s,t):
        for (a,x),(b,y) in zip(s.w,s.w[1:]):
            if t<=b:
                u=(t-a)/((b-a) or 1);u=u*u*(3-2*u);return x+(y-x)*u
        return s.w[-1][1]
    def off(s,t,k):
        """Point k half-widths to the belly side (negative: the back)."""
        (x,y),(dx,dy)=s.at(t);w=s.width(t)*k*s.side;return (x-dy*w,y+dx*w)
    def ang(s,t):
        d=s.at(t)[1];return math.degrees(math.atan2(d[1],d[0]))

def flat(d):
    """An SVG path (M L H V C Q, either case, and z) as a polygon."""
    P=[];x=y=0
    for cmd,a in re.findall(r'([MLHVCQmlhvcqz])([^MLHVCQmlhvcqz]*)',d):
        v=[float(k) for k in re.findall(r'-?\d*\.?\d+',a)];r=cmd.islower();k=cmd.upper()
        if k=='Z':continue
        n=dict(M=2,L=2,H=1,V=1,C=6,Q=4)[k]
        for i in range(0,len(v),n):
            q=v[i:i+n]
            if k=='H':x=q[0]+x*r;P.append((x,y));continue
            if k=='V':y=q[0]+y*r;P.append((x,y));continue
            q=[(q[j]+x*r,q[j+1]+y*r) for j in range(0,n,2)]
            if len(q)==1:P+=q
            else:
                B=[(x,y)]+q
                for s in range(1,33):
                    L=B
                    while len(L)>1:L=[tuple(a[j]+(b[j]-a[j])*s/32 for j in (0,1)) for a,b in zip(L,L[1:])]
                    P.append(L[0])
            x,y=q[-1]
    return Polygon(P).buffer(0)
def geo(g,f,x=''):
    """Any shape as one filled SVG path."""
    if g.is_empty:return ''
    d=''
    for p in getattr(g,'geoms',[g]):
        if p.geom_type!='Polygon' or p.area<14:continue
        p=p.simplify(.05)
        for ring in [p.exterior,*p.interiors]:d+='M'+'L'.join(pt(q) for q in list(ring.coords)[:-1])+'z'
    return path(d,f,x) if d else ''
def fillet(g,r):return g.buffer(r,quad_segs=32).buffer(-r,quad_segs=32)
def solid(r,t0=0,t1=1,n=130):
    """A ribbon as a solid with round ends."""
    C=[Point(r.at(t)[0]).buffer(r.width(t),quad_segs=32) for t in (t0+(t1-t0)*i/n for i in range(n+1))]
    return U([MultiPoint([*a.exterior.coords,*b.exterior.coords]).convex_hull for a,b in zip(C,C[1:])])
def capsule(a,b,w):return LineString([a,b]).buffer(w,quad_segs=12)
def paw(x,y,a,w,spread=24):
    """Palm and three fingers along angle a. Returns the shape and the claws."""
    m=rot((x+w*1.1,y),a,(x,y));L=[];K=[];base=[Point((x,y)).buffer(w),Point(m).buffer(w)]
    for i in (-1,0,1):
        b=rot((m[0],m[1]+i*w*.6),a,m);g=a+i*spread;l=w*(1.95 if i==0 else 1.75);e=rot((b[0]+l,b[1]),g,b)
        L.append(capsule(b,e,w*.52));K.append(capsule(rot((b[0]+l*1.02,b[1]),g,b),rot((b[0]+l+w*.16,b[1]),g,b),w*.24))
        base.append(Point(rot((b[0]+w*.75,b[1]),g,b)).buffer(w*.5))
    palm=U(base).convex_hull
    return palm,fillet(U([palm,*L]),w*.2),U(K)
def sole(x,g,s,d=1):
    """Flat foot on the ground at y=g with the ankle at x. d=-1 points it left."""
    p=flat('M-19-42C-20-22-29-16-29-8C-29-3-25 0-19 0L40 0C52 0 55-15 43-21C32-26 20-28 19-42z')
    f=Polygon([(x+q[0]*s*d,g+q[1]*s) for q in p.exterior.coords])
    return f.buffer(0),U([capsule((x+i*s*d,g-6*s),(x+(i+3)*s*d,g-6*s),3.6*s) for i in (13,27,41)])
class Tock:
    """Collects the parts, then draws them back to front."""
    def __init__(s,c,r,crest=(.12,.9),belly=(.4,.96),marks=(),throat=24,gap=None):
        s.c=c;s.r=r;s.throat=throat;s.gap=gap;s.torso=solid(r);s.near=[];s.over=[];s.far='';s.hd=None;s.marks=marks;s.crest=crest;s.belly=belly;s.front='';s.under='';s.wedge=None
    def limb(s,pts,w,end='paw',a=None,far=False,over=False,spread=24,size=1,shade=(7,2),d=1):
        """end 'sole': the last point is on the ground. 'foot': it is the ankle, and the foot turns by a."""
        c=s.c
        if end=='sole':
            x,g=pts[-1];r=Ribbon(pts[:-1]+[(x,g-34*size)],[(0,w[0]),(.5,w[0]*.84),(1,18.5*size)]);tip,claw=sole(x,g,size,d);palm=tip
        elif end=='foot':
            r=Ribbon(pts,[(0,w[0]),(.5,w[0]*.84),(1,18.5*size)])
            tip,claw=(shift(spin(q,a,origin=(0,0)),*pts[-1]) for q in sole(0,34*size,size));palm=tip
        else:
            r=Ribbon(pts,[(0,w[0]),(.5,w[0]*.86),(1,w[1])]);palm,tip,claw=paw(*pts[-1],r.ang(1) if a is None else a,w[1],spread)
        g=U([fillet(U([solid(r,n=60),palm]),24 if end=='sole' else 30),tip])
        if far:s.far+=geo(g,c['far'])+geo(claw,c['claw'])
        else:(s.over if over else s.near).append((g,claw,shade))
        return s
    def head(s,x,y,a=0,time=(2,0),mood='open',gape=0,flip=False,hold='',z=2.75,grin=True):
        """x, y: where the neck meets the skull. gape: how far the mouth opens, in degrees."""
        def W(g):
            f=lambda q:(lambda p:(x+(-p[0] if flip else p[0]),y+p[1]))(rot(((q[0]-27)*z,(q[1]-37)*z),a))
            return U([Polygon([f(q) for q in p.exterior.coords]).buffer(0) for p in getattr(g,'geoms',[g])])
        turn=lambda g,k:U([Polygon([rot(q,k,(24,44)) for q in p.exterior.coords]) for p in getattr(g,'geoms',[g])])
        c=s.c;grp=f'<g transform="translate({n1(x)} {n1(y)}) {"scale(-1 1) " if flip else ""}rotate({a}) scale({z}) translate(-27 -37)">'
        sock=Point(27,19).buffer(14.5,quad_segs=24);neck=Point(27,37).buffer(20.7,quad_segs=24);up=0;s.wedge=None;s.under=''
        if gape:
            up,dn=-gape*.62,gape*.38
            sk=turn(U([flat(SKULL),sock]),up);jw=turn(flat(JAWB),dn)
            A=rot((86,40),up,(24,44));B=rot((84,52),dn,(24,44));M=rot((78 if hold else 56,44),(up+dn)/2,(24,44))
            hole=flat(f'M34 45L{pt(A)}Q{pt(M)} {pt(B)}z')
            teeth=U([turn(flat(p+'z'),k) for d,k in ((UP,up),(DN,dn)) for p in d.split('z')[:3] if p])
            tongue=turn(flat('M42 52C48 42 62 41 74 52z'),dn)
            s.wedge=W(Polygon([(40,45),rot((130,42.6),up,(24,44)),rot((130,49.4),dn,(24,44))]))
            s.under=geo(W(hole),c['mouth'])+geo(W(tongue.intersection(hole)),c['tongue'])+hold+geo(W(teeth),'#fff')
            s.hd=W(U([sk,jw,neck,Point(42,46).buffer(7.5 if hold else .1,quad_segs=24)]))
        else:s.hd=W(U([flat(CLOSED),sock,neck]));s.under=hold
        t=f'<g transform="rotate({n1(up)} 24 44)">' if up else ''
        g='' if gape or not grin else line(GRIN,c['line'],3)
        s.front=grp+g+t+dot(83,35,2.3,c['line'])+eye(c,*time,mood,a+up,flip)+('</g>' if up else '')+'</g>'
        return s
    def ridge(s):
        if not s.crest:return Polygon()
        r=s.r;t=s.crest[0];L=[];step=.0015;last=None;run=0;need=0
        while t<s.crest[1]:
            p=r.off(t,-.94)
            if last:run+=math.dist(p,last)
            last=p
            if run>=need and not (s.gap and s.gap[0]<p[0]<s.gap[1] and p[1]>s.gap[2]):
                h=min(24,9+r.width(t)*.26);g=r.ang(t);k=r.side
                L.append(Polygon([rot(q,g,p) for q in ((p[0]-h*.62,p[1]+4*k),(p[0]-h*.62,p[1]),(p[0]-h*.2,p[1]-h*k),(p[0]+h*.62,p[1]),(p[0]+h*.62,p[1]+4*k))]).buffer(-2).buffer(4.5));run=0;need=h*1.5
            t+=step
        return U(L) if L else Polygon()
    def draw(s):
        c=s.c;r=s.r;limbs=U([g for g,_,_ in s.near]) if s.near else Polygon();hd=s.hd or Polygon()
        core=U([s.torso,hd,limbs]);skin=fillet(U([s.torso,hd]),s.throat);face=fillet(hd,24)
        if s.wedge:skin=U([skin.difference(s.wedge),hd])
        inner=skin
        soft=fillet(U([skin,limbs]),7)
        # Only the shoulders and hips are rounded: fingers and mouth keep their gaps.
        keep=limbs.buffer(1).intersection(skin.buffer(26));skin=U([skin,limbs,soft.intersection(keep.buffer(14)).difference(s.wedge or Polygon())])
        o=s.far+geo(s.ridge().difference(hd),c['shade'])+s.under+geo(skin,c['skin'])
        body=inner.difference(face).difference(s.wedge or Polygon());block=limbs
        if s.belly:
            a,b=s.belly;n=60;P=[r.off(a+(b-a)*i/n,1-.62*math.sin(math.pi*min(1,.5*i/n/.35 if i/n<.35 else .5+.0*i))) for i in range(n+1)]
            Q=[r.off(a+(b-a)*i/n,1.6) for i in range(n+1)]
            o+=geo(Polygon(P+Q[::-1]).buffer(0).intersection(body).difference(block),c['belly'])
        for t in s.marks:
            u=13/r.len;m=capsule(r.off(t-u,-.45),r.off(t+u,-.45),4.5)
            if not m.intersects(U([block.buffer(8),hd.buffer(6)])):o+=geo(m,c['shade'])
        sh=[shift(g,*v).difference(g).intersection(body) for g,_,v in s.near]
        o+=geo(U(sh+[shift(face,0,9).intersection(body).difference(face)]).difference(limbs),c['shade'])
        o+=geo(U([k for _,k,_ in s.near]) if s.near else Polygon(),c['claw'])+s.front
        for g,k,v in s.over:o+=geo(g.buffer(6).intersection(U([skin])).difference(g),c['shade'])+geo(g,c['skin'])+geo(k,c['claw'])
        return o
def ground(c,x0,x1,y):return line(f'M{x0} {y+5}H{x1}',c['floor'],10)
def drop(x,y,a,q,c):return f'<path transform="translate({x} {y}) rotate({a}) scale({q})" d="M0-24C6-10 14-2 14 8a14 14 0 0 1-28 0C-14-2-6-10 0-24z" fill="{c["water"]}"/>'
W=[(0,6),(.3,24),(.52,52),(.72,62),(.9,57),(1,56)]
P={}
def pose(n,use,vb,alt):
    def d(f):P[n]=(use,vb,alt,f);return f
    return d
@pose('setup','Setup, settings, docs',(0,0,660,450),'Tockodile winding the key in its own back with its tail')
def _(c):
    r=Ribbon([(236,176),(216,92),(142,46),(66,92),(44,200),(104,300),(230,326),(350,304),(424,236)],[(0,8),(.12,13),(.34,27),(.56,54),(.74,62),(.9,57),(1,56)])
    key=c['claw'] if c['skin']=='#A9DC4F' else c['wood']
    ring=lambda x:Point(x,112).buffer(50,quad_segs=24).difference(Point(x,112).buffer(25,quad_segs=24))
    k=U([ring(222),ring(338),Point(280,112).buffer(30),Polygon([(269,112),(291,112),(291,290),(269,290)])])
    k=fillet(k,16)
    f=Tock(c,r,(.16,.9),(.46,.97),(.66,.74,.8),gap=(238,322,200)).head(434,228,-3)
    f.limb([(400,310),(446,340),(456,430)],(27,17),'sole',far=True,size=.95)
    f.limb([(226,332),(268,362),(286,430)],(30,18),'sole',far=True)
    f.limb([(150,306),(206,346),(200,430)],(44,20),'sole',size=1.08)
    f.limb([(350,310),(396,346),(386,430)],(32,18),'sole')
    collar=Polygon([(250,280),(310,280),(300,254),(260,254)]).buffer(5)
    # The tail goes in front of the ring's top edge, through it, and behind the lower edge.
    low=k.intersection(Polygon([(150,120),(262,120),(262,190),(150,190)]))
    return ground(c,120,560,430)+geo(k,key)+geo(collar,c['shade'])+f.draw()+geo(low,key)
@pose('start','A job starts',(0,10,600,590),'Tockodile leaping out of the water to catch a job tag')
def _(c):
    dark=c['skin']=='#A9DC4F'
    r=Ribbon([(140,770),(160,620),(200,480),(246,360),(300,270)],[(0,40),(.35,68),(.7,66),(1,57)])
    hx,hy=world(308,258,2.75,-50,97,43)
    hold=tag(dict(c,tag=c['water2'] if dark else c['water']),hx,hy,-53,'none',1.1,hole=False)+f'<g transform="translate({n1(hx+14)} {n1(hy-18)})">'+path('M-9-15L17 0L-9 15z',c['ink'],f' stroke="{c["ink"]}" stroke-width="6" stroke-linejoin="round"')+'</g>'
    f=Tock(c,r,(.36,.92),(.2,.97),(.62,.74)).head(308,258,-50,(2,0),'open',23,hold=hold)
    f.limb([(300,372),(372,384),(424,322)],(24,15),a=-55,far=True)
    f.limb([(244,424),(330,462),(394,414)],(32,16),a=-40)
    s=dot(320,262,222,'#175841' if dark else c['moon'])+f.draw()
    s+=path('M20 560C60 540 70 520 58 482C92 500 104 512 116 528C128 500 122 470 104 440C150 466 170 500 176 548H290C296 510 316 486 352 462C340 492 342 510 350 528C366 508 384 498 412 494C396 520 402 542 440 560z',c['water'])
    s+=''.join(drop(*q,c) for q in ((34,456,-30,.9),(78,410,-18,1.05),(424,456,34,1.05),(468,492,50,.8)))
    return s+water(c,600,532,68)+glints(c,[(90,568,130),(300,568,190)])
@pose('hold','Retrying, in progress',(0,110,800,340),'Tockodile leaning back and pulling hard on a job tag tied to a post')
def _(c):
    dark=c['skin']=='#A9DC4F';post=c['wood2'] if dark else c['wood'];rope=c['belly'] if dark else c['shade']
    r=Ribbon([(34,160),(28,250),(72,336),(166,362),(262,310),(340,234)],W)
    X,Y,A=352,224,4;tx,ty=world(X,Y,2.75,A,100,44);hx=tx+46*1.1
    hold=tag(dict(c,tag=c['water2'] if dark else c['water']),tx,ty,180,'back',1.1)
    f=Tock(c,r,(.1,.9),(.42,.96),(.6,.7,.8)).head(X,Y,A,(2,3),'keen',19,hold=hold)
    f.limb([(316,300),(402,338),(478,432)],(27,17),'sole',far=True)
    f.limb([(196,366),(262,376),(306,432)],(32,18),'sole',far=True)
    f.limb([(146,348),(222,356),(228,432)],(46,20),'sole',size=1.08)
    f.limb([(276,312),(352,346),(408,432)],(33,18),'sole')
    s=path('M724 162a16 16 0 0 1 16-16h18a16 16 0 0 1 16 16V436h-50z',post)+ground(c,24,790,432)
    s+=f.draw()
    return s+line(f'M{n1(hx)} {n1(ty)}L727 {n1(ty)}M727 {n1(ty-7)}h44M727 {n1(ty+7)}h44',rope,8)
@pose('alert','Missed or failed jobs',(0,20,660,440),'Tockodile bellowing, with a red warning flag on its tail')
def _(c):
    r=Ribbon([(140,64),(94,150),(78,262),(132,346),(250,358),(350,304),(394,230)],W)
    f=Tock(c,r,(.2,.9),(.42,.97),(.6,.7,.8)).head(404,220,-16,(2,1),'open',44)
    f.limb([(376,328),(432,356),(446,440)],(27,17),'sole',far=True)
    f.limb([(238,366),(282,390),(312,440)],(31,18),'sole',far=True)
    f.limb([(166,338),(228,360),(218,440)],(44,20),'sole',size=1.08)
    f.limb([(340,318),(392,352),(382,440)],(32,18),'sole')
    # The tail comes up behind the tag and out through the hole in it.
    hx,hy=r.at(.055)[0];flag=tag(c,hx+46*1.3,hy,0,'bang',1.3,True)
    return ground(c,110,560,440)+f.draw()+flag+dot(hx,hy,13,c['ink'])+geo(U([solid(r,0,.055,20),solid(r,.05,.1,20).intersection(Point(hx,hy).buffer(13))]),c['skin'])
@pose('done','Success, nothing to report',(0,60,760,420),'Tockodile lying back in a pool, looking at the sky')
def _(c):
    dark=c['skin']=='#A9DC4F';Y=346
    r=Ribbon([(679,262),(659,336),(581,388),(445,376),(305,362),(169,318)],[(0,6),(.2,24),(.45,52),(.68,66),(.88,60),(1,56)])
    f=Tock(c,r,None,(.44,.98)).head(167,298,-98,(2,0),'open')
    f.limb([(515,386),(561,356),(575,304)],(26,17),a=-78,far=True,spread=20)
    f.limb([(445,392),(499,366),(511,300)],(34,20),a=-86,spread=20)
    f.limb([(239,346),(301,368),(369,324)],(28,16),a=-10,over=True)
    # The pool: solid water in front of the body.
    top=[(12+i*4,Y+5*math.sin(i*4/52*2*math.pi)) for i in range(185)]
    pool=Polygon(top+[(748-368*(1-math.cos(math.pi*k/40)),Y+124*math.sin(math.pi*k/40)**.85) for k in range(1,40)]).buffer(0)
    lip=lambda a,b:line('M'+'L'.join(pt(q) for q in top if a<=q[0]<=b),c['water2'],7)
    s=dot(500,190,112,'#175841' if dark else c['moon'])+f.draw()+geo(pool,c['water'])
    return s+lip(14,746)+glints(c,[(96,378,120),(300,386,60),(520,380,130),(210,418,150),(450,424,90),(330,452,110)])
@pose('asleep','Empty and paused',(0,20,760,420),'Tockodile asleep, draped over the branch of a tree')
def _(c):
    r=Ribbon([(74,404),(46,350),(58,270),(108,188),(200,152),(300,156),(392,166)],W)
    f=Tock(c,r,(.1,.9),None,(.62,.7,.78,.86)).head(402,170,2,(2,0),'shut')
    b=Tock(c,r)
    b.limb([(352,190),(372,268),(366,322)],(23,14),a=94,far=True,spread=16)
    b.limb([(210,190),(238,280),(232,336)],(27,16),a=94,far=True,spread=16)
    f.limb([(150,206),(172,290),(162,350)],(40,19),a=94,spread=16,shade=(6,0))
    f.limb([(314,186),(326,284),(318,346)],(30,16),a=94,spread=16,shade=(6,0))
    # The branch grows out of a trunk, so it has something to hold it up.
    trunk=path('M676 20H760V440H662C684 380 690 320 684 262C668 246 640 240 600 241V199C650 198 680 188 685 150C688 110 684 64 676 20z',c['wood'])
    s=trunk+b.far+path('M610 206C606 160 622 128 640 112l12 8C640 142 636 170 644 206z',c['wood'])+path('M646 118c-22-20-22-46-6-66 24 14 28 42 6 66z',c['water'])
    return s+path('M34 206C180 196 380 212 650 196a22 22 0 0 1 2 44C400 252 180 236 34 250a22 22 0 0 1 0-44z',c['wood'])+f.draw()
@pose('lost','404, not found',(20,0,480,640),'Tockodile bent into a question mark, scratching its chin, with a clock for the dot')
def _(c):
    r=Ribbon([(250,500),(248,436),(286,370),(372,300),(398,186),(326,98),(216,106)],[(0,12),(.14,30),(.36,50),(.6,61),(.85,58),(1,56)],side=-1)
    f=Tock(c,r,(.1,.86),(.3,.97),(.46,.56,.66,.76)).head(204,116,12,(2,0),'worried',flip=True)
    f.limb([(366,232),(300,290),(226,272),(200,212)],(29,15),a=-108,over=True)
    return f.draw()+dot(250,582,46,c['skin'])+dot(250,582,33,'#fff')+line('M250 562V582L267 592',c['line'],9)
@pose('peek','Top edge of a card or section',(0,30,420,160),'Tockodile peeking over an edge')
def _(c):
    s=Tock(c,Ribbon([(122,300),(122,320)],[(0,5),(1,5)]),(1,1),None).head(122,168,0,(2,0),'calm',z=3.9,grin=False)
    s=s.draw()
    for x in (66,254):
        h=fillet(U([capsule((x+i*25,166 if i else 161),(x+i*25,210),12.5) for i in (-1,0,1)]),3)
        s+=geo(h.buffer(6),c['shade'])+geo(h,c['skin'])+geo(U([capsule((x+i*25,184),(x+i*25,186),5.5) for i in (-1,0,1)]),c['claw'])
    return s
@pose('long','Divider across a page',(0,20,1600,225),'A very long Tockodile walking')
def _(c):
    r=Ribbon([(20,50),(90,132),(230,150),(500,136),(900,136),(1200,134),(1336,112)],[(0,6),(.12,26),(.24,50),(.4,56),(.9,57),(1,56)])
    f=Tock(c,r,(.05,.94),(.18,.98),[.24+.058*i for i in range(13)]).head(1350,112)
    for x in (300,1130):f.limb([(x+50,150),(x+96,180),(x+110,232)],(27,17),'sole',far=True)
    for x,w in ((286,42),(1096,34)):f.limb([(x,146),(x+44,178),(x+20,232)],(w,18),'sole',size=1.05)
    return ground(c,30,1570,232)+f.draw()

if __name__=='__main__':
    out=sys.argv[1];os.makedirs(out,exist_ok=True)
    for n,(use,vb,alt,f) in P.items():
        for t,c in T.items():open(f'{out}/{n}-{t}.svg','w').write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{" ".join(map(str,vb))}" role="img" aria-label="{alt}">{f(c)}</svg>\n')
