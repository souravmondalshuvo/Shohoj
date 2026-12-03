import{A as e,B as t,C as n,D as r,E as i,F as a,G as o,H as s,I as c,L as l,M as u,N as d,O as f,P as p,R as m,S as h,T as g,U as _,V as v,W as y,_ as b,a as x,b as S,c as ee,d as C,f as w,g as T,h as E,i as te,j as D,k as O,l as k,m as A,n as j,o as ne,p as M,r as N,s as re,u as ie,v as P,w as ae,x as oe,y as F,z as se}from"./CampusRoute-K82KBf_o.js";var I=class e extends O{constructor(){let t=e.SkyShader,n=new se({name:t.name,uniforms:s.clone(t.uniforms),vertexShader:t.vertexShader,fragmentShader:t.fragmentShader,side:1,depthWrite:!1});super(new w(1,1,1),n),this.isSky=!0}};I.SkyShader={name:`SkyShader`,uniforms:{turbidity:{value:2},rayleigh:{value:1},mieCoefficient:{value:.005},mieDirectionalG:{value:.8},sunPosition:{value:new o},cloudScale:{value:2e-4},cloudSpeed:{value:2e-5},cloudCoverage:{value:.4},cloudDensity:{value:.4},cloudElevation:{value:.5},showSunDisc:{value:1},time:{value:0}},vertexShader:`
		uniform vec3 sunPosition;
		uniform float rayleigh;
		uniform float turbidity;
		uniform float mieCoefficient;

		varying vec3 vWorldPosition;
		varying vec3 vSunDirection;
		varying float vSunfade;
		varying vec3 vBetaR;
		varying vec3 vBetaM;
		varying float vSunE;

		// constants for atmospheric scattering
		const float e = 2.71828182845904523536028747135266249775724709369995957;
		const float pi = 3.141592653589793238462643383279502884197169;

		// wavelength of used primaries, according to preetham
		const vec3 lambda = vec3( 680E-9, 550E-9, 450E-9 );
		// this pre-calculation replaces older TotalRayleigh(vec3 lambda) function:
		// (8.0 * pow(pi, 3.0) * pow(pow(n, 2.0) - 1.0, 2.0) * (6.0 + 3.0 * pn)) / (3.0 * N * pow(lambda, vec3(4.0)) * (6.0 - 7.0 * pn))
		const vec3 totalRayleigh = vec3( 5.804542996261093E-6, 1.3562911419845635E-5, 3.0265902468824876E-5 );

		// mie stuff
		// K coefficient for the primaries
		const float v = 4.0;
		const vec3 K = vec3( 0.686, 0.678, 0.666 );
		// MieConst = pi * pow( ( 2.0 * pi ) / lambda, vec3( v - 2.0 ) ) * K
		const vec3 MieConst = vec3( 1.8399918514433978E14, 2.7798023919660528E14, 4.0790479543861094E14 );

		// earth shadow hack
		// cutoffAngle = pi / 1.95;
		const float cutoffAngle = 1.6110731556870734;
		const float steepness = 1.5;
		const float EE = 1000.0;

		float sunIntensity( float zenithAngleCos ) {
			zenithAngleCos = clamp( zenithAngleCos, -1.0, 1.0 );
			return EE * max( 0.0, 1.0 - pow( e, -( ( cutoffAngle - acos( zenithAngleCos ) ) / steepness ) ) );
		}

		vec3 totalMie( float T ) {
			float c = ( 0.2 * T ) * 10E-18;
			return 0.434 * c * MieConst;
		}

		void main() {

			vec4 worldPosition = modelMatrix * vec4( position, 1.0 );
			vWorldPosition = worldPosition.xyz;

			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
			gl_Position.z = gl_Position.w; // set z to camera.far

			vSunDirection = normalize( sunPosition );

			vSunE = sunIntensity( vSunDirection.y );

			vSunfade = 1.0 - clamp( 1.0 - exp( ( sunPosition.y / 450000.0 ) ), 0.0, 1.0 );

			float rayleighCoefficient = rayleigh - ( 1.0 * ( 1.0 - vSunfade ) );

			// extinction (absorption + out scattering)
			// rayleigh coefficients
			vBetaR = totalRayleigh * rayleighCoefficient;

			// mie coefficients
			vBetaM = totalMie( turbidity ) * mieCoefficient;

		}`,fragmentShader:`
		varying vec3 vWorldPosition;
		varying vec3 vSunDirection;
		varying vec3 vBetaR;
		varying vec3 vBetaM;
		varying float vSunE;

		uniform float mieDirectionalG;
		uniform float cloudScale;
		uniform float cloudSpeed;
		uniform float cloudCoverage;
		uniform float cloudDensity;
		uniform float cloudElevation;
		uniform float showSunDisc;
		uniform float time;

		// gradient at a lattice corner; sinless hash so every GPU produces the same clouds
		vec2 gradient( vec2 i ) {
			vec3 p = fract( i.xyx * vec3( 0.1031, 0.1030, 0.0973 ) );
			p += dot( p, p.yzx + 33.33 );
			return fract( ( p.xx + p.yz ) * p.zy ) * 2.0 - 1.0;
		}

		// 2D gradient noise: isotropic lobes like Perlin at value-noise cost
		float noise( vec2 p ) {
			vec2 i = floor( p );
			vec2 f = fract( p );
			vec2 u = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 ); // quintic fade
			float a = dot( gradient( i ), f );
			float b = dot( gradient( i + vec2( 1.0, 0.0 ) ), f - vec2( 1.0, 0.0 ) );
			float c = dot( gradient( i + vec2( 0.0, 1.0 ) ), f - vec2( 0.0, 1.0 ) );
			float d = dot( gradient( i + vec2( 1.0, 1.0 ) ), f - vec2( 1.0, 1.0 ) );
			return mix( mix( a, b, u.x ), mix( c, d, u.x ), u.y ) * 1.6; // ~[-1,1]
		}

		// fbm; per-octave drift makes clouds billow instead of scrolling as a rigid stamp
		float fbm( vec2 p, float drift ) {
			float result = 0.0;
			float amplitude = 1.0;
			for ( int i = 0; i < 4; i ++ ) {
				result += amplitude * noise( p );
				amplitude *= 0.5;
				p = p * 2.0 + drift;
			}
			return result;
		}

		// constants for atmospheric scattering
		const float pi = 3.141592653589793238462643383279502884197169;

		const float n = 1.0003; // refractive index of air
		const float N = 2.545E25; // number of molecules per unit volume for air at 288.15K and 1013mb (sea level -45 celsius)

		// optical length at zenith for molecules
		const float rayleighZenithLength = 8.4E3;
		const float mieZenithLength = 1.25E3;
		// 66 arc seconds -> degrees, and the cosine of that
		const float sunAngularDiameterCos = 0.999956676946448443553574619906976478926848692873900859324;

		// 3.0 / ( 16.0 * pi )
		const float THREE_OVER_SIXTEENPI = 0.05968310365946075;
		// 1.0 / ( 4.0 * pi )
		const float ONE_OVER_FOURPI = 0.07957747154594767;

		float rayleighPhase( float cosTheta ) {
			return THREE_OVER_SIXTEENPI * ( 1.0 + pow( cosTheta, 2.0 ) );
		}

		float hgPhase( float cosTheta, float g ) {
			float g2 = pow( g, 2.0 );
			float inverse = 1.0 / pow( 1.0 - 2.0 * g * cosTheta + g2, 1.5 );
			return ONE_OVER_FOURPI * ( ( 1.0 - g2 ) * inverse );
		}

		void main() {

			vec3 direction = normalize( vWorldPosition - cameraPosition );

			// optical length
			// cutoff angle at 90 to avoid singularity in next formula.
			float zenithAngle = acos( max( 0.0, direction.y ) );
			float inverse = 1.0 / ( cos( zenithAngle ) + 0.15 * pow( 93.885 - ( ( zenithAngle * 180.0 ) / pi ), -1.253 ) );
			float sR = rayleighZenithLength * inverse;
			float sM = mieZenithLength * inverse;

			// combined extinction factor
			vec3 Fex = exp( -( vBetaR * sR + vBetaM * sM ) );

			// in scattering
			float cosTheta = dot( direction, vSunDirection );

			float rPhase = rayleighPhase( cosTheta * 0.5 + 0.5 );
			vec3 betaRTheta = vBetaR * rPhase;

			float mPhase = hgPhase( cosTheta, mieDirectionalG );
			vec3 betaMTheta = vBetaM * mPhase;

			vec3 Lin = pow( vSunE * ( ( betaRTheta + betaMTheta ) / ( vBetaR + vBetaM ) ) * ( 1.0 - Fex ), vec3( 1.5 ) );
			Lin *= mix( vec3( 1.0 ), pow( vSunE * ( ( betaRTheta + betaMTheta ) / ( vBetaR + vBetaM ) ) * Fex, vec3( 1.0 / 2.0 ) ), clamp( pow( 1.0 - vSunDirection.y, 5.0 ), 0.0, 1.0 ) );

			// nightsky
			float theta = acos( direction.y ); // elevation --> y-axis, [-pi/2, pi/2]
			float phi = atan( direction.z, direction.x ); // azimuth --> x-axis [-pi/2, pi/2]
			vec2 uv = vec2( phi, theta ) / vec2( 2.0 * pi, pi ) + vec2( 0.5, 0.0 );
			vec3 L0 = vec3( 0.1 ) * Fex;

			// composition + solar disc
			float sundisc = clamp( ( cosTheta - sunAngularDiameterCos ) * 50000.0, 0.0, 1.0 ) * showSunDisc;
			vec3 sundiscColor = ( 760.0 * sundisc ) * min( vSunE * Fex, 80.0 );

			vec3 texColor = ( Lin + L0 ) * 0.04 + sundiscColor + vec3( 0.0, 0.0003, 0.00075 );

			// Clouds
			if ( direction.y > 0.0 && cloudCoverage > 0.0 ) {

				// Project to cloud plane (higher elevation = clouds appear lower/closer)
				float elevation = mix( 1.0, 0.1, cloudElevation );
				vec2 cloudUV = direction.xz / ( direction.y * elevation );
				cloudUV *= cloudScale;
				cloudUV += time * cloudSpeed;

				// Cloud density field
				float evolve = time * cloudSpeed * 300.0;
				float cloudNoise = clamp( fbm( cloudUV * 1000.0, evolve ) * 0.7 + 0.5, 0.0, 1.0 );

				// Large-scale coverage variation: clear gaps next to dense banks
				float region = noise( cloudUV * 300.0 ) * 0.37 + 0.5;
				float cov = clamp( cloudCoverage + ( region - 0.5 ) * 0.6, 0.0, 1.0 );

				// Carve clouds where noise rises above the coverage level
				float threshold = 1.0 - cov;
				float cloudMask = smoothstep( threshold, threshold + 0.3, cloudNoise );

				// Fade clouds near horizon (adjusted by elevation)
				float horizonFade = smoothstep( 0.0, 0.03 + 0.06 * cloudElevation, direction.y );
				cloudMask *= horizonFade;

				// Cloud lighting from the sky's own radiance
				float dayFactor = smoothstep( -0.08, 0.3, vSunDirection.y );
				vec3 sunColor = vSunE * Fex * 0.22 * 0.04; // 0.22 ~ albedo/pi, 0.04 = exposure; the aerial composite adds the eye-leg extinction
				vec3 skyAmbient = Lin * 0.04 + vec3( 0.0, 0.0003, 0.00075 );

				// Beer-powder self-shadow from the sampled density
				float depth = max( 0.0, cloudNoise - threshold );
				float beer = exp( depth * -4.0 );
				float powder = 1.0 - beer * beer; // beer*beer == exp(-8*depth)
				float shade = mix( 0.45, 1.0, clamp( beer * powder * 2.6, 0.0, 1.0 ) ); // 2.6 = 1/0.385, normalizes beer*powder peak to 1

				// Henyey-Greenstein forward lobe ( g = 0.7 ): silver lining on rims toward the sun
				float silver = clamp( 0.51 / pow( 1.49 - cosTheta * 1.4, 1.5 ), 0.0, 3.0 ); // 0.51=1-g^2, 1.49=1+g^2, 1.4=2g
				float edge = cloudMask * ( 1.0 - cloudMask ) * 4.0;

				vec3 cloudColor = skyAmbient + sunColor * shade;
				cloudColor += sunColor * silver * edge * 0.6;
				cloudColor *= max( dayFactor, 0.03 );

				// Cloud opacity via Beer's law: density sets how solid the clouds get
				float alpha = ( 1.0 - exp( depth * cloudDensity * -12.0 ) ) * horizonFade;

				// Occlude the sun disc/glow behind opaque cloud
				texColor -= L0 * 0.04 * alpha;

				// Composite through the atmosphere so distant clouds dissolve into haze
				vec3 cloudAerial = mix( texColor, cloudColor, Fex );
				texColor = mix( texColor, cloudAerial, alpha );

			}

			gl_FragColor = vec4( texColor, 1.0 );

			#include <tonemapping_fragment>
			#include <colorspace_fragment>

		}`};function L(e){let t=e>>>0||1;return()=>{t=t+1831565813>>>0;let e=t;return e=Math.imul(e^e>>>15,e|1),e^=e+Math.imul(e^e>>>7,e|61),((e^e>>>14)>>>0)/4294967296}}function ce(e){let t=0;for(let n=0;n<e.length;n++){let r=e[n],i=e[(n+1)%e.length];r&&i&&(t+=r[0]*i[1]-i[0]*r[1])}return t/2}function R(e,t){let n=!1;for(let r=0,i=t.length-1;r<t.length;i=r++){let a=t[r],o=t[i];a&&o&&a[1]>e[1]!=o[1]>e[1]&&e[0]<(o[0]-a[0])*(e[1]-a[1])/(o[1]-a[1])+a[0]&&(n=!n)}return n}function le(e,t,n){if(t!==null&&t>=1)return Math.min(t,40);let r=L(4100+n)();return e<45?1:e<120?2+Math.floor(r*4):e<450?5+Math.floor(r*5):e<2e3?6+Math.floor(r*7):4+Math.floor(r*6)}function z(e,t,n){let r=n[0]-t[0],i=n[1]-t[1],a=r*r+i*i,o=a>0?Math.max(0,Math.min(1,((e[0]-t[0])*r+(e[1]-t[1])*i)/a)):0;return Math.hypot(e[0]-(t[0]+o*r),e[1]-(t[1]+o*i))}var B=new Set([`primary`,`secondary`,`tertiary`,`trunk`,`residential`,`unclassified`,`living_street`]);function V(e,t){return e.map(e=>{let n=e.map(e=>e[0]),r=e.map(e=>e[1]);return{x1:Math.min(...n)-t,x2:Math.max(...n)+t,y1:Math.min(...r)-t,y2:Math.max(...r)+t,outline:e}})}function H(e,t,n){return e[0]>t.x1-n&&e[0]<t.x2+n&&e[1]>t.y1-n&&e[1]<t.y2+n}function ue(e,t,n=1){let r=Number.isFinite(n)&&n>0?n:1,i=L(4200),a=V(e.buildings.map(e=>e.outline),1.5),o=V(e.water,1),s=e.roads.filter(e=>!e.kind.startsWith(`water-`)),c=e=>H(e,t,3)||a.some(t=>e[0]>t.x1&&e[0]<t.x2&&e[1]>t.y1&&e[1]<t.y2&&(R(e,t.outline)||de(e,t.outline,1.5)))||o.some(t=>e[0]>t.x1&&e[0]<t.x2&&e[1]>t.y1&&e[1]<t.y2&&R(e,t.outline))||s.some(t=>{for(let n=1;n<t.path.length;n++){let r=t.path[n-1],i=t.path[n];if(r&&i&&z(e,r,i)<t.width/2+.8)return!0}return!1}),l=e.trees.filter(e=>!H(e,t,3));for(let t of e.roads){if(!B.has(t.kind))continue;let e=t.width/2+1.8,n=i()*12;for(let a=1;a<t.path.length;a++){let o=t.path[a-1],s=t.path[a];if(!o||!s)continue;let u=Math.hypot(s[0]-o[0],s[1]-o[1]);if(u<.01)continue;let d=(s[0]-o[0])/u,f=(s[1]-o[1])/u;for(;n<u;n+=(11+i()*6)*r)for(let t of[-1,1]){if(i()<.35)continue;let r=[o[0]+d*n-f*e*t,o[1]+f*n+d*e*t];c(r)||l.push(r)}n-=u}}for(let t of e.green){if(t.kind===`pitch`)continue;let e=t.outline.map(e=>e[0]),n=t.outline.map(e=>e[1]),a=9*Math.sqrt(r);for(let r=Math.min(...e);r<Math.max(...e);r+=a)for(let e=Math.min(...n);e<Math.max(...n);e+=a){let n=[r+(i()-.5)*a,e+(i()-.5)*a];i()<.45&&R(n,t.outline)&&!c(n)&&l.push(n)}}return l}function de(e,t,n){for(let r=0;r<t.length;r++){let i=t[r],a=t[(r+1)%t.length];if(i&&a&&z(e,i,a)<n)return!0}return!1}function fe(e,t,n=1){let r=Number.isFinite(n)&&n>0?n:1,i=L(4300),a=[],o=.12,s=Math.cos(o),c=Math.sin(o);for(let n=-t;n<t;){let l=70+i()*40;for(let u=-t;u<t;){let d=50+i()*30;for(let f=n+2;f<n+l-6;){let n=12+i()*12;for(let l of[0,1]){let p=d/2-3,m=f+n/2,h=u+(l===0?p/2+1:d-p/2-1),g=m*s-h*c,_=m*c+h*s,v=Math.hypot(g,_),y=v>=e&&v<=t&&i()<(v<t*.6?.82:.6)/r,b=i();y&&a.push({x:g,y:_,length:n-1.5,width:p-1-i()*4,storeys:b<.04?14+Math.floor(i()*10):4+Math.floor(i()*7),turn:o,tone:i()})}f+=n}u+=d+12}n+=l+12}return a}var U={trunk:2.2,primary:2.2,secondary:1.8,tertiary:1.4,residential:.9,unclassified:.8,living_street:.6,service:.35};function pe(e,t,n=1){let r=Number.isFinite(n)&&n>0?n:1,i=L(4500),a=[];for(let n of e.roads){let e=U[n.kind];if(e===void 0||n.width<4)continue;let o=n.width>=10;for(let s=1;s<n.path.length;s++){let c=n.path[s-1],l=n.path[s];if(!c||!l)continue;let u=Math.hypot(l[0]-c[0],l[1]-c[1]);if(u<2)continue;let d=(l[0]-c[0])/u,f=(l[1]-c[1])/u,p=Math.floor(u/10*(e/r)+i());for(let e=0;e<p;e++){let e=2+i()*Math.max(0,u-4),r=i()<.5?-1:1,s=i()<(o?.1:.35),l=i(),p=o&&l<.12?`bus`:l<(o?.55:.4)?`car`:l<.75?`cng`:`rickshaw`,m=n.width/2,h=s?m-(p===`bus`?1.6:1.1):m/2,g=c[0]+d*e-f*h*r,_=c[1]+f*e+d*h*r;if(H([g,_],t,4))continue;let v=Math.atan2(f,d)+(r<0?Math.PI:0)+(i()-.5)*.08;a.push({x:g,y:_,turn:v,kind:p,tone:i()})}}}return a}function me(e,t){let n=L(4600),r=V(e.buildings.map(e=>e.outline),.5),i=[],a=[];for(let o of e.roads){if(!B.has(o.kind)&&o.kind!==`service`)continue;let e=n()<.5?-1:1,s=o.width/2+.7,c=n()*20,l=-1;for(let u=1;u<o.path.length;u++){let d=o.path[u-1],f=o.path[u];if(!d||!f)continue;let p=Math.hypot(f[0]-d[0],f[1]-d[1]);if(p<.01)continue;let m=(f[0]-d[0])/p,h=(f[1]-d[1])/p;for(;c<p;c+=28+n()*8){let n=[d[0]+m*c-h*s*e,d[1]+h*c+m*s*e];H(n,t,3)||r.some(e=>n[0]>e.x1&&n[0]<e.x2&&n[1]>e.y1&&n[1]<e.y2&&R(n,e.outline))?l=-1:(i.push({x:n[0],y:n[1],road:Math.atan2(-m*e,h*e)}),l>=0&&a.push([l,i.length-1]),l=i.length-1)}c-=p}}return{poles:i,spans:a}}function he(e,t=4950){let n=L(t),r=[];for(let t of e)n()<.2||r.push({x:t.x+Math.cos(t.road)*1.4,y:t.y+Math.sin(t.road)*1.4,turn:t.road});return r}var ge={car:{half:2.16,h:.66,spread:[-.62,.62]},cng:{half:1.31,h:.9,spread:[0]},bus:{half:5.26,h:.78,spread:[-.95,.95]},rickshaw:null};function _e(e){let t=[];for(let n of e){let e=ge[n.kind];if(!e)continue;let r=Math.cos(n.turn),i=Math.sin(n.turn);for(let a of e.spread){let o=n.x-i*a,s=n.y+r*a;t.push({x:o+r*e.half,y:s+i*e.half,h:e.h,kind:`head`}),t.push({x:o-r*e.half,y:s-i*e.half,h:e.h,kind:`tail`})}}return t}function ve(e){let t=new Map;for(let n of e){let e=n.width/2;for(let r=1;r<n.path.length;r++){let i=n.path[r-1],a=n.path[r];if(!i||!a)continue;let o={a:i,b:a,half:e},s=Math.floor((Math.min(i[0],a[0])-e)/20),c=Math.floor((Math.max(i[0],a[0])+e)/20),l=Math.floor((Math.min(i[1],a[1])-e)/20),u=Math.floor((Math.max(i[1],a[1])+e)/20);for(let e=s;e<=c;e++)for(let n=l;n<=u;n++){let r=`${e},${n}`,i=t.get(r)??[];i.push(o),t.set(r,i)}}}return(e,n)=>{let r=Math.floor((e[0]-n)/20),i=Math.floor((e[0]+n)/20),a=Math.floor((e[1]-n)/20),o=Math.floor((e[1]+n)/20);for(let s=r;s<=i;s++)for(let r=a;r<=o;r++)for(let i of t.get(`${s},${r}`)??[])if(z(e,i.a,i.b)<=i.half+n)return!0;return!1}}function ye(e){return ve(e.roads.filter(e=>B.has(e.kind)))}function be(e,t,n,r){return{x:e,y:t,turn:n,height:1.5+r()*.28,tone:r(),skin:r()}}function xe(e,t){return t.some(t=>e[0]>t.x1&&e[0]<t.x2&&e[1]>t.y1&&e[1]<t.y2&&R(e,t.outline))}function Se(e,t,n,r=1){let i=Number.isFinite(r)&&r>0?r:1,a=L(4800),o=V(e.buildings.map(e=>e.outline),.3),s=ve(e.roads.filter(e=>!e.kind.startsWith(`water-`))),c=[];for(let r of e.roads){let e=U[r.kind];if(e!==void 0)for(let l=1;l<r.path.length;l++){let u=r.path[l-1],d=r.path[l];if(!u||!d)continue;let f=Math.hypot(d[0]-u[0],d[1]-u[1]);if(f<2||z([0,0],u,d)>n)continue;let p=(d[0]-u[0])/f,m=(d[1]-u[1])/f,h=Math.floor(f/9*(e/i)+a());for(let e=0;e<h;e++){let e=a()*f,i=a()<.5?-1:1,l=r.width/2+.6+a()*1.4,d=[u[0]+p*e-m*l*i,u[1]+m*e+p*l*i],h=a()<.2,g=Math.atan2(m,p)+(a()<.5?Math.PI:0),_=h?Math.atan2(m,p)-i*Math.PI/2:g+(a()-.5)*.3;Math.hypot(d[0],d[1])>n||H(d,t,1)||s(d,0)||xe(d,o)||c.push(be(d[0],d[1],_,a))}}}return c}function Ce(e,t,n,r,i){let a=L(i),o=e.map(e=>e[0]),s=e.map(e=>e[1]),[c,l,u,d]=[Math.min(...o),Math.max(...o),Math.min(...s),Math.max(...s)],f=r=>R(r,e)&&!t.some(e=>H(r,e,0))&&!(n&&H(r,n,0)),p=[];for(let e=0;p.length<r&&e<r*30;e++){let e=[c+a()*(l-c),u+a()*(d-u)];if(!f(e))continue;let t=a()<.3?2+Math.floor(a()*2):1;for(let n=0;n<t&&p.length<r;n++){let r=n/t*Math.PI*2+a(),i=t>1?[e[0]+Math.cos(r)*.6,e[1]+Math.sin(r)*.6]:e;if(!f(i))continue;let o=t>1?Math.atan2(e[1]-i[1],e[0]-i[0]):a()*Math.PI*2;p.push(be(i[0],i[1],o,a))}}return p}function we(e,t){let n=Math.max(t.x1-e[0],0,e[0]-t.x2),r=Math.max(t.y1-e[1],0,e[1]-t.y2);return Math.hypot(n,r)}function Te(e,t,n=6){let r=L(4900),i=V(e.buildings.map(e=>e.outline),.3),a=[];for(let n of e.roads)if(!(U[n.kind]===void 0||n.width<4))for(let e=1;e<n.path.length;e++){let r=n.path[e-1],i=n.path[e];if(!r||!i)continue;let o=Math.hypot(i[0]-r[0],i[1]-r[1]);if(o<10)continue;let s=(i[0]-r[0])/o,c=(i[1]-r[1])/o,l=-1,u=e=>{let n=we([r[0]+s*e,r[1]+c*e],t);return n>0&&n<=20};for(let e=0;e<=o;e+=2)if(u(e)&&l<0&&(l=e),(!u(e)||e+2>o)&&l>=0){let i=u(e)?e:e-2;if(i-l>=10){let e=(l+i)/2,o=t=>[r[0]+s*e-c*t*n.width,r[1]+c*e+s*t*n.width],u=we(o(1),t)<we(o(-1),t)?1:-1;a.push({a:r,ux:s,uy:c,from:l,to:i,side:u,half:n.width/2})}l=-1}}a.sort((e,t)=>t.to-t.from-(e.to-e.from));let o=[],s=[];for(let e of a){if(s.length>=n)break;let a=[e.a[0]+e.ux*((e.from+e.to)/2),e.a[1]+e.uy*((e.from+e.to)/2)];if(s.some(e=>Math.hypot(e[0]-a[0],e[1]-a[1])<40))continue;s.push(a);let c=Math.min(12,Math.floor((e.to-e.from-2)/1.7)),l=e.half-1.1,u=Math.atan2(e.uy,e.ux);for(let n=0;n<c;n++){let a=e.from+1+n*1.7+(r()-.5)*.3,s=[e.a[0]+e.ux*a-e.uy*l*e.side,e.a[1]+e.uy*a+e.ux*l*e.side];if(H(s,t,1)||xe(s,i))continue;let c=u+e.side*1.1+(r()-.5)*.5;o.push({x:s[0],y:s[1],turn:c,kind:`rickshaw`,tone:r()})}}return o}new Map([{id:`nikunja`,name:`Nikunja`,label:`Nikunja`,aka:`Nikunjo`,kind:`dormitory`,levels:10,levelsFrom:`osm`,roof:`hip`,roofParts:[{cx:109.2,cy:-74.5,length:44,width:21.7,angle:30.8},{cx:149.9,cy:-51.7,length:37.1,width:24.2,angle:30.8}],facade:`dorm`,osmWay:1181827288,about:`Dormitory. OpenStreetMap names it Nikunja and gives it ten storeys; the RS handbook spells it Nikunjo. The tallest building on campus: two hipped red roofs with raised ridge lights, over white walls with balconies.`,footprint:[[84.7,-76.5],[88.1,-82.1],[91.8,-88.3],[100,-83.5],[103.8,-89.1],[133.6,-72.6],[131.6,-69.2],[136.8,-66],[140.1,-71.5],[165.2,-56.4],[161.8,-50],[164.4,-47.9],[161.7,-41.1],[163.6,-39.7],[159.6,-31.8]]},{id:`maloncho`,name:`Maloncho`,label:`Maloncho`,aka:`Malancha`,kind:`dormitory`,levels:6,levelsFrom:`osm`,roof:`flat-stubs`,facade:`dorm`,osmWay:1181827287,about:`Dormitory. OpenStreetMap names it Maloncho and gives it six storeys; the RS handbook's duty list mentions the Maloncho dormitory field. In the February 2026 satellite image its flat roof carries column stubs, the way a building is left ready for another floor.`,footprint:[[71.3,-59.2],[76.5,-67.6],[112.4,-45.4],[110,-41.6],[117.3,-37.1],[119.2,-40.1],[148.8,-21.8],[140.7,-8.9],[133.7,-13.2],[127.4,-3.3],[104,-17.8],[108.9,-25.5],[102,-29.8],[97.6,-22.9],[74.8,-37],[81,-47],[75.6,-50.4],[78.3,-54.9]]},{id:`east-block`,name:null,label:`East block`,kind:`unknown`,levels:6,levelsFrom:`photo`,roof:`flat`,facade:`fins`,osmWay:1181827284,about:`The building with the rounded west end, north of the gate. Six storeys counted in the RS handbook's photograph of it: white walls, yellow window fins and red-brick sills. OpenStreetMap tags it as a café; no public source says what it is used for.`,footprint:[[125.8,39.7],[122,31.3],[127.2,24],[152.3,37],[140.4,79.1],[105.6,73.7],[109.7,58.2],[119.5,60.9],[120.6,58],[118.5,54.7],[118.5,52],[118.5,49],[120.1,44.6],[122.6,41.6]]},{id:`dorm-two-wing`,name:null,label:`Three-storey dormitory`,kind:`dormitory`,levels:3,levelsFrom:`osm`,roof:`hip`,roofParts:[{cx:24.8,cy:48.4,length:32.6,width:11.8,angle:33.2},{cx:50.2,cy:43.4,length:30.3,width:10.9,angle:33}],facade:`dorm`,osmWay:1236280106,about:`Two hipped-roof wings joined by a stair. OpenStreetMap tags it as a dormitory of three storeys but gives no name.`,footprint:[[8,44.5],[35.2,62.3],[41.3,53],[35.9,49.5],[40,43.2],[59.9,56.2],[65.9,47.1],[40.5,30.6],[34.9,39.1],[33.7,38.3],[29.6,44.5],[14.4,34.6]]},{id:`north-block`,name:null,label:`North block`,kind:`unknown`,levels:3,levelsFrom:`osm`,roof:`hip`,roofParts:[{cx:85,cy:52.9,length:29.3,width:14.4,angle:21.2}],facade:`dorm`,osmWay:587837339,about:`Three storeys under a hipped red roof, like the dormitories beside it. OpenStreetMap gives its height but not its name or use.`,footprint:[[68.8,54.3],[96,64.9],[101.3,51.5],[74,40.9]]},{id:`courtyard-building`,name:null,label:`Courtyard building`,kind:`unknown`,levels:4,levelsFrom:`imagery`,roof:`flat`,facade:`bands`,osmWay:1181827286,about:`A U-shaped, flat-roofed building round a courtyard that opens to the north-east, with stepped terraces along one side. Probably the main academic building whose courtyard BRACU had redesigned, but no source names it. The storey count is estimated from how far it leans in the satellite image.`,footprint:[[55.4,-69.6],[61.4,-63.3],[51.3,-48.1],[37.6,-56.3],[31.1,-61.2],[37.6,-97.3],[75.7,-90],[83.6,-88.1],[75.7,-76.9],[70.3,-77.9],[45.3,-82.6],[46.1,-78.6],[45.3,-74.2],[43.9,-71.2]]},{id:`anandapur`,name:`Anandapur`,label:`Anandapur`,aka:`Anondopur`,kind:`hall`,levels:1,levelsFrom:`imagery`,roof:`gable`,roofParts:[{cx:-17.6,cy:38.5,length:37.2,width:25,angle:-57.3}],facade:`hall`,osmWay:587837346,about:`The big red-roofed hall by the fields. OpenStreetMap names it Anandapur; the RS handbook lists Anandapur as a Wi-Fi zone and gives students cleaning duty in and around it. Single-storey; its height is estimated.`,footprint:[[-38.2,47.4],[-17.2,60.8],[3,29.6],[-18.1,16.1]]},{id:`west-block`,name:null,label:`West block`,kind:`unknown`,levels:5,levelsFrom:`imagery`,roof:`flat`,facade:`bands`,osmWay:1181827281,about:`A small white block near the west wall. Five storeys, estimated from its lean and shadow in the satellite image; no source names it.`,footprint:[[-129,37.8],[-115.6,39.9],[-114.2,31],[-127.6,28.9]]},{id:`west-shed`,name:null,label:`Long shed, west`,kind:`shed`,levels:1,levelsFrom:`imagery`,roof:`gable`,roofParts:[{cx:-143.6,cy:33.9,length:21.5,width:8.1,angle:-3.2}],facade:`shed`,osmWay:1181827282,about:`A single-storey shed with a red roof.`,footprint:[[-154,38.6],[-132.6,37.4],[-133.1,29.4],[-154.5,30.5]]},{id:`north-west-shed`,name:null,label:`Long shed, north-west`,kind:`shed`,levels:1,levelsFrom:`imagery`,roof:`gable`,roofParts:[{cx:-146.1,cy:75.2,length:22.3,width:8.8,angle:88.7}],facade:`shed`,osmWay:1341427979,about:`A single-storey shed with a red roof in the strip of land along the north-west wall.`,footprint:[[-142,63.9],[-141.5,86.2],[-150.2,86.4],[-150.8,64.1]]},{id:`hut-south`,name:null,label:`Small shed`,kind:`shed`,levels:1,levelsFrom:`imagery`,roof:`gable`,roofParts:[{cx:-140,cy:16.5,length:8.1,width:6,angle:9.3}],facade:`shed`,osmWay:null,about:`A small red-roofed shed among the trees, traced from the satellite image; not in OpenStreetMap.`,footprint:[[-143.4,12.9],[-135.5,14.2],[-136.6,20.1],[-144.5,18.8]]},{id:`hut-south-2`,name:null,label:`Small shed`,kind:`shed`,levels:1,levelsFrom:`imagery`,roof:`gable`,roofParts:[{cx:-128.5,cy:7.5,length:10.1,width:5,angle:15}],facade:`shed`,osmWay:null,about:`A small red-roofed shed among the trees, traced from the satellite image; not in OpenStreetMap.`,footprint:[[-132.7,3.8],[-123,6.4],[-124.3,11.2],[-134,8.6]]}].map(e=>[e.id,e]));function W(e,t){let n=e.length,r=e[(t%n+n)%n];if(!r)throw RangeError(`empty outline`);return r}function Ee(e){let t=0;for(let n=0;n<e.length;n++){let[r,i]=W(e,n),[a,o]=W(e,n+1);t+=r*o-a*i}return t/2}function G(e){let t=e>>>0;return()=>{t=t+1831565813>>>0;let e=t;return e=Math.imul(e^e>>>15,e|1),e^=e+Math.imul(e^e>>>7,e|61),((e^e>>>14)>>>0)/4294967296}}function K(e,t,n){let r=e*374761393+t*668265263+n*2147483647|0;return r=Math.imul(r^r>>>13,1274126177),r^=r>>>16,(r>>>0)/4294967296}function De(e,t,n,r){let i=Math.floor(e),a=Math.floor(t),o=e-i,s=t-a,c=e=>(e%n+n)%n,l=K(c(i),c(a),r),u=K(c(i+1),c(a),r),d=K(c(i),c(a+1),r),f=K(c(i+1),c(a+1),r),p=o*o*(3-2*o),m=s*s*(3-2*s);return l+(u-l)*p+(d-l)*m+(l-u-d+f)*p*m}function q(e,t,n,r,i){let a=0,o=.5,s=0,c=n;for(let n=0;n<r;n++)a+=o*De(e*c,t*c,c,i+n*17),s+=o,o*=.5,c*=2;return a/s}function J(e){let t=new Uint8ClampedArray(new ArrayBuffer(e*e*4));return{size:e,data:t,set(e,n,r,i,a=255){let o=e*4;t[o]=n,t[o+1]=r,t[o+2]=i,t[o+3]=a}}}function Y(e,t){let n=document.createElement(`canvas`);n.width=e.size,n.height=e.size;let r=n.getContext(`2d`);return r&&r.putImageData(new ImageData(e.data,e.size,e.size),0,0),Oe(new A(n),t)}function Oe(e,t){return e.colorSpace=t?l:``,e.wrapS=c,e.wrapT=c,e.anisotropy=8,e.generateMipmaps=!0,e.minFilter=r,e.magFilter=i,e.needsUpdate=!0,e}function ke(e,t,n){let r=new Uint8Array(t*t*4),i=(n,r)=>e[(r+t)%t*t+(n+t)%t]??0;for(let e=0;e<t;e++)for(let a=0;a<t;a++){let o=(i(a+1,e)-i(a-1,e))*n,s=(i(a,e+1)-i(a,e-1))*n,c=Math.hypot(o,s,1),l=(e*t+a)*4;r[l]=(-o/c*.5+.5)*255,r[l+1]=(s/c*.5+.5)*255,r[l+2]=(1/c*.5+.5)*255,r[l+3]=255}return Oe(new P(r,t,t,a,_),!1)}var X=e=>e<0?0:e>255?255:e;function Ae(e,t,n=1){let r=J(512),i=new Float32Array(262144),a=G(t+5),o=Array.from({length:18},()=>({x:a(),w:.004+a()*.02,len:.15+a()*.55,a:.25+a()*.6}));for(let a=0;a<512;a++)for(let s=0;s<512;s++){let c=s/512,l=a/512,u=q(c,l,8,5,t),d=q(c,l,64,2,t+3),f=0;for(let e of o){let t=Math.min(Math.abs(c-e.x),1-Math.abs(c-e.x));t<e.w&&l<e.len&&(f+=e.a*(1-t/e.w)*(1-l/e.len))}f+=Math.max(0,(l-.82)/.18)*.35,f+=Math.max(0,u-.55)*1.4,f*=n;let p=1-.06*(u-.5)-.03*(d-.5)-.18*Math.min(1,f),m=a*512+s;r.set(m,X(e[0]*p-f*18),X(e[1]*p-f*20),X(e[2]*p-f*24)),i[m]=d*.6+u*.4}return{map:Y(r,!0),normalMap:ke(i,512,1.2)}}function je(e,t){let n=J(256),r=new Float32Array(65536);for(let i=0;i<256;i++)for(let a=0;a<256;a++){let o=Math.sin(a/256*13*Math.PI*2),s=q(a/256,i/256,6,4,t),c=Math.max(0,q(a/256,i/256,10,3,t+4)-.62)*2.5,l=.82+.18*o,u=.85+.25*s,d=i*256+a;n.set(d,X(e[0]*l*u-c*40),X(e[1]*l*u+c*5),X(e[2]*l*u-c*10)),r[d]=o*.5+.5}return{map:Y(n,!0),normalMap:ke(r,256,3)}}function Me(e){let t=J(128);for(let n=0;n<128;n++)for(let r=0;r<128;r++){let i=Math.sin(n/128*30*Math.PI*2),a=.84+.16*i-(i<-.85?.22:0),o=Math.max(0,n/128-.7)*.9,s=q(r/128,n/128,5,3,e),c=236*a*(.9+.14*s)*(1-o);t.set(n*128+r,X(c),X(c),X(c*.97))}return Y(t,!0)}function Ne(e){let t=J(256),n=G(e),r=new Uint8Array(65536),i=(e,t,n,i)=>{for(let a=Math.max(0,Math.floor(t));a<Math.min(256,Math.ceil(i));a++)for(let t=Math.max(0,Math.floor(e));t<Math.min(256,Math.ceil(n));t++)r[a*256+t]=1};i(0,0,256,10),i(0,246,256,256);let a=14+n()*10;for(;a<226;){let e=2+Math.floor(n()*4),t=a;for(let t=0;t<e&&a<240;t++){let e=7+n()*6,t=70+n()*40;i(a,40,a+e*.35,40+t),n()<.6&&i(a+e*.35,40+t-14,a+e,40+t),n()<.5&&i(a+e*.65,50,a+e,40+t*.6),a+=e+2}i(t-2,34,a,44),a+=10+n()*8}for(a=30+n()*30;a<216;){let e=3+n()*3;i(a,176,a+e,202+n()*8),a+=e+2+(n()<.2?6:0)}for(let n=0;n<65536;n++){let i=q(n%256/256,Math.floor(n/256)/256,4,2,e+1),a=r[n]?34:240*(.93+.07*i);t.set(n,X(a),X(a),X(r[n]?40:a))}return Y(t,!0)}function Pe(e,t=172){let n=J(512),r=new Float32Array(262144);for(let i=0;i<512;i++)for(let a=0;a<512;a++){let o=a/512,s=i/512,c=q(o,s,6,5,e),l=Math.max(0,q(o,s,3,4,e+2)-.5)*1.8,u=Math.abs(q(o,s,12,3,e+7)-.5)<.006&&q(o,s,4,2,e+8)>.58?.25:0,d=t*(.9+.2*c)-l*55-u*80,f=i*512+a;n.set(f,X(d),X(d-3),X(d-8-l*6)),r[f]=c}return{map:Y(n,!0),normalMap:ke(r,512,1.5)}}function Fe(e){let t=J(512),n=new Float32Array(262144);for(let r=0;r<512;r++){let i=r/512*8,a=Math.floor(i),o=i-a,s=a%2?8:4;for(let i=0;i<512;i++){let c=i/512*s+(a%4==1?.5:0),l=Math.floor(c),u=c-l,d=o<.12||u<.05/(s/4),f=K((l%s+s)%s,a,e),p=q(i/512,r/512,32,3,e+1),m=r*512+i;if(d){let e=150+p*30;t.set(m,e,e-6,e-16),n[m]=0}else{let e=.75+.35*f+.15*(p-.5);t.set(m,X(150*e),X(72*e),X(52*e)),n[m]=.8+p*.2}}}return{map:Y(t,!0),normalMap:ke(n,512,4)}}var Ie={width:1.2,height:1.3,sill:.9,grille:!1},Z={width:2,height:1.55,sill:.75,grille:!0};function Le(e,t,n,r=Ie){let i=Ae([255,255,255],t,1.6),a=i.map.image,o=e.map((e,n)=>Re((t,n)=>{t.fillStyle=`rgb(${e[0]},${e[1]},${e[2]})`,t.fillRect(0,0,n,n),a&&(t.globalCompositeOperation=`multiply`,t.drawImage(a,0,0,n,n),t.globalCompositeOperation=`source-over`)},t+n*31,r)),s=null,c=n?.image;return c&&(s=Re((e,t)=>{let n=t/3,r=t*.6/3.2;for(let i=t-r;i>-r;i-=r)for(let a=0;a<t;a+=n)e.drawImage(c,a,i,n,r)},t+97,r)),i.map.dispose(),{maps:o,brickMap:s,normalMap:i.normalMap??null}}function Re(e,t,n=Ie){let r=document.createElement(`canvas`);r.width=256,r.height=256;let i=r.getContext(`2d`);if(i){e(i,256);let r=G(t+9),a=(3-n.width)/2/3*256,o=n.width/3*256,s=256-(n.sill+n.height)/3.2*256,c=n.height/3.2*256;i.fillStyle=`#1f272b`,i.fillRect(a,s,o,c);for(let e=0;e<4;e++){let t=r();t<.5||(i.fillStyle=t<.8?`rgba(120,112,98,0.35)`:`rgba(170,150,120,0.4)`,i.fillRect(a+e*o/4,s,o/4,c))}i.strokeStyle=r()<.5?`#5f6a6e`:`#2f5b4f`,i.lineWidth=3;for(let e=1;e<4;e++)i.beginPath(),i.moveTo(a+e*o/4,s),i.lineTo(a+e*o/4,s+c),i.stroke();if(n.grille){i.strokeStyle=`rgba(214,212,204,0.85)`,i.lineWidth=1.5;for(let e=a+4;e<a+o;e+=7)i.beginPath(),i.moveTo(e,s),i.lineTo(e,s+c),i.stroke();i.lineWidth=2.5;for(let e of[.02,.5,.98])i.beginPath(),i.moveTo(a,s+c*e),i.lineTo(a+o,s+c*e),i.stroke()}i.fillStyle=`rgba(0,0,0,0.25)`,i.fillRect(a-6,s-12,o+12,8),i.fillStyle=`rgba(255,255,255,0.35)`,i.fillRect(a-8,s-16,o+16,5)}return ze(r)}function ze(e){return Oe(new A(e),!0)}function Be(e){let t=J(512),n=G(e);for(let r=0;r<512;r++)for(let i=0;i<512;i++){let a=X(128+(q(i/512,r/512,16,4,e)-.5)*56+(n()-.5)*10);t.set(r*512+i,a,a,a)}let r=document.createElement(`canvas`);r.width=512,r.height=512;let i=r.getContext(`2d`);if(i){i.putImageData(new ImageData(t.data,512,512),0,0);for(let e=0;e<14;e++){let e=n()*512,t=n()*512,r=10+n()*26;for(let[n,a]of[-512,0,512].flatMap(e=>[-512,0,512].map(t=>[e,t]))){let o=i.createRadialGradient(e+n,t+a,0,e+n,t+a,r);o.addColorStop(0,`rgba(176,176,176,0.55)`),o.addColorStop(1,`rgba(176,176,176,0)`),i.fillStyle=o,i.fillRect(e+n-r,t+a-r,r*2,r*2)}}i.lineCap=`round`;for(let e=0;e<26e3;e++){let e=n()*512,t=n()*512,r=n()*Math.PI*2,a=4+n()*11,o=n()<.5?70+n()*40:150+n()*50;i.strokeStyle=`rgba(${o|0},${o|0},${o|0},${(.35+n()*.4).toFixed(2)})`,i.lineWidth=.8+n()*1.1;let s=Math.cos(r)*a,c=Math.sin(r)*a,l=(n()-.5)*a*.6;for(let n of[0,-512,512])for(let r of[0,-512,512]){let o=e+n,u=t+r;o+a<0||o-a>512||u+a<0||u-a>512||(i.beginPath(),i.moveTo(o,u),i.quadraticCurveTo(o+s/2-c/a*l,u+c/2+s/a*l,o+s,u+c),i.stroke())}}}return Oe(new A(r),!1)}var Q={x1:-330,x2:330,y1:-240,y2:240},Ve=.5;Math.round((Q.x2-Q.x1)/Ve),Math.round((Q.y2-Q.y1)/Ve);function He(e,t,n=Q.x2-Q.x1,r){let i=new D({map:e,roughness:.97,metalness:0}),a=n/3,o=r?`if ( vGroundAt.x > ${(r.x1+3).toFixed(2)} && vGroundAt.x < ${(r.x2-3).toFixed(2)} && -vGroundAt.y > ${(r.y1+3).toFixed(2)} && -vGroundAt.y < ${(r.y2-3).toFixed(2)} ) discard;`:``;return i.onBeforeCompile=e=>{e.uniforms.detailMap={value:t},e.uniforms.detailRepeat={value:a},r&&(e.vertexShader=e.vertexShader.replace(`#include <common>`,`#include <common>
varying vec2 vGroundAt;`).replace(`#include <begin_vertex>`,`#include <begin_vertex>
  vGroundAt = ( modelMatrix * vec4( transformed, 1.0 ) ).xz;`),e.fragmentShader=e.fragmentShader.replace(`#include <common>`,`#include <common>
varying vec2 vGroundAt;`).replace(`#include <clipping_planes_fragment>`,`#include <clipping_planes_fragment>\n  ${o}`)),e.fragmentShader=e.fragmentShader.replace(`#include <common>`,`#include <common>
uniform sampler2D detailMap;
uniform float detailRepeat;`).replace(`#include <map_fragment>`,`#include <map_fragment>
  // Blades and grain up close, calmer with distance (where they would only
  // shimmer); broader patches of lighter and darker, greener and drier
  // ground at the two coarser scales, which also hide the tile's repeat.
  float detailNear = 1.0 - smoothstep( 15.0, 260.0, length( vViewPosition ) );
  // Blades only where the map is grass or earth: paving is a grey of low
  // saturation (measured near enough to sRGB through a square root), and
  // streaked with blades it read as rippled water in the shade.
  vec3 srgbish = sqrt( max( diffuseColor.rgb, vec3( 0.0 ) ) );
  float hi = max( srgbish.r, max( srgbish.g, srgbish.b ) );
  float sat = ( hi - min( srgbish.r, min( srgbish.g, srgbish.b ) ) ) / ( hi + 0.001 );
  float soil = smoothstep( 0.17, 0.3, sat );
  vec3 blades = texture2D( detailMap, vMapUv * detailRepeat ).rgb * 2.0;
  // Paving: the same texture blurred and greyed, a mottle of wear and grit.
  float grit = dot( texture2D( detailMap, vMapUv * detailRepeat * 0.6 + 0.13, 1.5 ).rgb, vec3( 0.333 ) ) * 2.0;
  vec3 fine = mix( vec3( mix( 1.0, grit, 0.45 ) ), blades, soil );
  diffuseColor.rgb *= mix( vec3( 1.0 ), fine, 0.55 + 0.75 * detailNear );
  diffuseColor.rgb *= mix( 1.0, texture2D( detailMap, vMapUv * detailRepeat / 9.0 + 0.37 ).r * 2.0, 0.8 );
  float patchy = texture2D( detailMap, vMapUv * detailRepeat / 31.0 + 0.71 ).r * 2.0 - 1.0;
  diffuseColor.rgb *= vec3( 1.0 + 0.10 * patchy, 1.0 + 0.02 * patchy, 1.0 - 0.10 * patchy );`)},i.customProgramCacheKey=()=>r?`rs-ground-detail-3-holed`:`rs-ground-detail-3`,i}var Ue={x1:-2560,x2:2560,y1:-2560,y2:2560},We=2.5;Math.round((Ue.x2-Ue.x1)/We),Math.round((Ue.y2-Ue.y1)/We);function Ge(e){let t=G(e),n=[{x:0,y:.15,z:0,s:.68}];for(let e=0;e<5;e++){let r=e/5*Math.PI*2+(t()-.5)*.7,i=.42+t()*.12;n.push({x:Math.cos(r)*i,y:-.05+(t()-.3)*.35,z:Math.sin(r)*i,s:.46+t()*.14})}let r=[],i=[],a=[];for(let e of n){let n=new h(1,1);n.deleteAttribute(`uv`),n.deleteAttribute(`normal`);let o=ie(n);n.dispose();let s=o.getAttribute(`position`),c=r.length/3;for(let n=0;n<s.count;n++){let a=.84+t()*.3,o=s.getY(n),c=e.x+s.getX(n)*e.s*a,l=e.y+o*e.s*a*(o<0?.6:1),u=e.z+s.getZ(n)*e.s*a;r.push(c,l,u);let d=Math.min(1,Math.max(0,(l+.6)/1.4)),f=Math.min(1,Math.hypot(c,u)/.8),p=.42+.4*d+.18*f;i.push(p,p,p)}let l=o.getIndex();if(l)for(let e=0;e<l.count;e++)a.push(c+l.getX(e));o.dispose()}let o=new M;return o.setAttribute(`position`,new F(r,3)),o.setAttribute(`color`,new F(i,3)),o.setIndex(a),o.computeVertexNormals(),o}function Ke(){let e=new D({vertexColors:!0,roughness:.92});return e.onBeforeCompile=e=>{e.vertexShader=e.vertexShader.replace(`#include <common>`,`#include <common>
varying vec3 vLeaf;`).replace(`#include <begin_vertex>`,`#include <begin_vertex>
  vLeaf = position * 7.0;`),e.fragmentShader=e.fragmentShader.replace(`#include <common>`,`#include <common>
varying vec3 vLeaf;
float leafHash( vec3 p ) {
  p = fract( p * 0.3183099 + 0.1 );
  p *= 17.0;
  return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) );
}
float leafNoise( vec3 x ) {
  vec3 i = floor( x );
  vec3 f = fract( x );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( mix( leafHash( i ), leafHash( i + vec3( 1, 0, 0 ) ), f.x ),
                   mix( leafHash( i + vec3( 0, 1, 0 ) ), leafHash( i + vec3( 1, 1, 0 ) ), f.x ), f.y ),
              mix( mix( leafHash( i + vec3( 0, 0, 1 ) ), leafHash( i + vec3( 1, 0, 1 ) ), f.x ),
                   mix( leafHash( i + vec3( 0, 1, 1 ) ), leafHash( i + vec3( 1, 1, 1 ) ), f.x ), f.y ), f.z );
}`).replace(`#include <color_fragment>`,`#include <color_fragment>
  float leafA = leafNoise( vLeaf );
  float leafB = leafNoise( vLeaf * 2.7 + 11.0 );
  diffuseColor.rgb *= 0.62 + 0.55 * leafA * ( 0.6 + 0.4 * leafB );`).replace(`#include <normal_fragment_begin>`,`#include <normal_fragment_begin>
  normal = normalize( normal + 0.55 * ( vec3( leafNoise( vLeaf * 1.9 + 3.0 ), leafNoise( vLeaf * 1.9 + 7.0 ), leafNoise( vLeaf * 1.9 + 5.0 ) ) - 0.5 ) );`)},e.customProgramCacheKey=()=>`rs-country-foliage`,e}function qe(){let e=[],t=[];for(let n=0;n<12;n++){let r=n/12*Math.PI*2+n%2*.2,i=n%3==0?.35:.1,a=Math.cos(r),o=Math.sin(r),s=(e,t)=>{let n=.11*Math.sin(Math.PI*Math.min(1,e*1.1)),r=i*e-.75*e*e;return[a*e-o*n*t,r,o*e+a*n*t]};for(let n=0;n<5;n++){let r=n/5,i=(n+1)/5,a=s(r,-1),o=s(r,1),c=s(i,-1),l=s(i,1);e.push(...a,...o,...l,...a,...l,...c);let u=.6+.4*r,d=.6+.4*i;t.push(u,u,u,u,u,u,d,d,d,u,u,u,d,d,d,d,d,d)}}let n=new M;return n.setAttribute(`position`,new F(e,3)),n.setAttribute(`color`,new F(t,3)),n.computeVertexNormals(),n}var Je=(Ue.x2-Ue.x1)/4;function Ye(e,t,r){let i=new Map;for(let e of r){let t=`${Math.floor(e.m.elements[12]/Je)},${Math.floor(e.m.elements[14]/Je)}`,n=i.get(t)??[];n.push(e),i.set(t,n)}return[...i.values()].map(r=>{let i=new n(e,t,r.length);return r.forEach((e,t)=>{i.setMatrixAt(t,e.m),i.setColorAt(t,e.c)}),i.computeBoundingSphere(),i})}function Xe(e,t){let n=[[62,86,40],[52,76,36],[74,94,46],[58,80,44],[84,98,52]],r=(e,t)=>{let r=n[Math.floor(e*n.length)%n.length]??[60,84,40],i=t*(.85+e*7.31%1*.3);return new T().setRGB(r[0]/255*i,r[1]/255*i,r[2]/255*i,l)},i=new o(0,1,0),a=new p,s=[],c=[],u=[],d=new T(`#4a3f33`);for(let t of e)if(a.setFromAxisAngle(i,t.turn),t.palm)c.push({m:new f().compose(new o(t.x,t.top/2,-t.y),a,new o(.4,t.top,.4)),c:d}),u.push({m:new f().compose(new o(t.x,t.top,-t.y),a,new o(t.w,t.w,t.w)),c:r(t.tone,1.05)});else{s.push({m:new f().compose(new o(t.x,t.top,-t.y),a,new o(t.w,t.h,t.w*(.8+t.tone*.4))),c:r(t.tone,1)});let e=.15*t.w;c.push({m:new f().compose(new o(t.x,t.top/2,-t.y),a,new o(e,t.top,e)),c:d})}let m=t(Ke()),h=t(new D({vertexColors:!0,roughness:.9,side:2})),g=t(Ge(9605)),_=t(qe()),v=t(new b(.4,.6,1,7,1,!0)),y=t(new D({roughness:1}));return[...Ye(g,m,s),...Ye(_,h,u),...Ye(v,y,c)]}var Ze=.8,Qe=e=>e[0],$e=e=>-e[1];function et(e){return Ee(e)<0?[...e].reverse():[...e]}function tt(e,t,n,r,i=0,a=!1,o=0){let s=et(e),c=[],l=[],u=[],d=o;for(let e=0;e<s.length;e++){let o=W(s,e),f=W(s,e+1),p=f[0]-o[0],m=f[1]-o[1],h=Math.hypot(p,m);if(h<.05)continue;let g=m/h*i,_=-p/h*i,v=c.length/3,y=[o[0]+g,o[1]+_],b=[f[0]+g,f[1]+_];c.push(Qe(y),t,$e(y),Qe(b),t,$e(b),Qe(b),n,$e(b),Qe(y),n,$e(y));let x=d/4,S=(d+h)/4;l.push(x,t/r,S,t/r,S,n/r,x,n/r),a?u.push(v,v+2,v+1,v,v+3,v+2):u.push(v,v+1,v+2,v,v+2,v+3),d+=h}let f=new M;return f.setAttribute(`position`,new F(c,3)),f.setAttribute(`uv`,new F(l,2)),f.setIndex(u),f.computeVertexNormals(),f}function nt(e,n){let r=new t(et(e).map(e=>new y(e[0],e[1]))),i=new v(r);return i.rotateX(-Math.PI/2),i.translate(0,n,0),i}function rt(e,t=0){let n=e.angle*Math.PI/180,r=Math.cos(n),i=Math.sin(n),a=e.length/2+t,o=e.width/2+t;return[[e.cx-a*r+o*i,e.cy-a*i-o*r],[e.cx+a*r+o*i,e.cy+a*i-o*r],[e.cx+a*r-o*i,e.cy+a*i+o*r],[e.cx-a*r-o*i,e.cy-a*i+o*r]]}var it=(e,t)=>new o(Qe(e),t,$e(e));function at(e,t){let n=[],r=[],i=new o(0,1,0);for(let[a,s,c]of e){let e=new o().subVectors(s,a).cross(new o().subVectors(c,a)).normalize();e.y<0&&e.negate();let l=new o().crossVectors(i,e);l.lengthSq()<1e-6&&l.set(1,0,0),l.normalize();let u=new o().crossVectors(e,l).normalize();for(let e of[a,s,c])n.push(e.x,e.y,e.z),r.push(e.dot(l)/t,e.dot(u)/t)}let a=new M;return a.setAttribute(`position`,new F(n,3)),a.setAttribute(`uv`,new F(r,2)),a.computeVertexNormals(),a}function ot(e,t,n){let r=Ze*.6,[i,a,o,s]=rt(e,r).map(e=>it(e,t)),c=e.angle*Math.PI/180,l=e.length/2+r,u=it([e.cx-l*Math.cos(c),e.cy-l*Math.sin(c)],t+n),d=it([e.cx+l*Math.cos(c),e.cy+l*Math.sin(c)],t+n),f=at([[i,a,d],[i,d,u],[o,s,u],[o,u,d]],1),[p,m,h,g]=rt(e,0).map(e=>it(e,t)),_=e.length/2,v=it([e.cx-_*Math.cos(c),e.cy-_*Math.sin(c)],t+n*(1-r/(e.width/2+r)));return{roof:f,gables:at([[m,h,it([e.cx+_*Math.cos(c),e.cy+_*Math.sin(c)],t+n*(1-r/(e.width/2+r)))],[g,p,v]],4)}}function st(e){return e.onBeforeCompile=e=>{e.fragmentShader=e.fragmentShader.replace(`#include <map_fragment>`,`#include <map_fragment>
  vec3 slabMean = texture2D( map, vMapUv, 12.0 ).rgb + 0.001;
  // From a well-blurred level: magnified, the tile's hairline cracks would
  // turn into dark rivers and rings across the roof; blurred, only the
  // stains survive.
  vec3 broad = texture2D( map, vMapUv * 0.19 + 0.21, 5.0 ).rgb / slabMean;
  vec3 broader = texture2D( map, vMapUv * 0.067 + 0.53, 5.5 ).rgb / slabMean;
  float damp = clamp( dot( broad * broader, vec3( 0.333 ) ), 0.4, 1.6 );
  diffuseColor.rgb *= mix( 1.0, damp, 1.3 );
  float mould = 1.0 - smoothstep( 0.7, 0.88, damp );
  diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 0.55, 0.6, 0.52 ), mould );`)},e.customProgramCacheKey=()=>`rs-weathered-slab`,e}var ct=`
float rsHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float rsNoise( float x ) {
  float i = floor( x );
  float f = fract( x );
  return mix( rsHash( vec2( i, 0.0 ) ), rsHash( vec2( i + 1.0, 0.0 ) ), f * f * ( 3.0 - 2.0 * f ) );
}
float rsNoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( rsHash( i ), rsHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( rsHash( i + vec2( 0.0, 1.0 ) ), rsHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}`;function lt(e,t){return e.onBeforeCompile=e=>{e.uniforms.metresPerU={value:t},e.vertexShader=e.vertexShader.replace(`#include <common>`,`#include <common>
varying float vWallHeight;`).replace(`#include <begin_vertex>`,`#include <begin_vertex>
  vWallHeight = ( modelMatrix * vec4( transformed, 1.0 ) ).y;`),e.fragmentShader=e.fragmentShader.replace(`#include <common>`,`#include <common>\nvarying float vWallHeight;\nuniform float metresPerU;\n${ct}`).replace(`#include <map_fragment>`,`#include <map_fragment>
  float along = vMapUv.x * metresPerU;
  // Streaks: narrow, a few metres apart, each fading in and out over several
  // storeys; gathered in some stretches of wall more than others.
  float streak = pow( rsNoise( along * 1.7 ), 5.0 ) * smoothstep( 0.25, 0.7, rsNoise( along * 0.21 + 3.1 ) );
  streak *= 0.35 + 0.65 * rsNoise( vec2( along * 0.9, vWallHeight * 0.09 ) );
  // Broad stretches cleaner or dirtier, a few repaints apart.
  float wash = 0.93 + 0.1 * rsNoise( along * 0.06 + 7.3 );
  // Damp at the foot, with a ragged top edge.
  float damp = 1.0 - smoothstep( 0.5, 1.4 + 0.6 * rsNoise( along * 1.3 ), vWallHeight );
  diffuseColor.rgb *= wash * ( 1.0 - 0.42 * streak );
  diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 0.62, 0.66, 0.6 ), damp * 0.8 );`)},e.customProgramCacheKey=()=>`rs-grimed-wall`,e}[`#1b2126`,`#1b2126`,`#1b2126`,`#1b2126`,`#20282e`,`#20282e`,`#3e342c`,`#323c48`,`#4a2e2e`,`#58534a`,`#2f4031`,`#7d7a70`].map(e=>new T(e)),new T(`#2ecc71`).multiplyScalar(.06);var ut=[[214,208,194],[222,204,166],[226,206,140],[170,196,206],[178,204,180],[216,172,152],[170,168,160]],dt=[0,0,0,0,1,1,1,6,6,6,2,5];function ft(e,t){let n=G(7700+t),r=n();if(e<70)return{kind:`hut`,storeys:1,walls:r<.55?`tin`:r<.85?`brick`:Math.floor(n()*(ut.length-1)),roof:n()<.55?`tin-silver`:n()<.75?`tin-rust`:`tin-blue`,tank:!1,stairHead:!1,stubs:!1};if(e>1200)return{kind:`shed`,storeys:1,walls:ut.length-1,roof:r<.6?`sheet-pale`:`sheet-blue`,tank:!1,stairHead:!1,stubs:!1};let i=e<150?2:e<400?4:6,a=1+Math.floor(n()*i),o=n()<.2?`brick`:Math.floor(n()*ut.length);return a===1&&n()<.3?{kind:`house`,storeys:a,walls:o,roof:n()<.6?`tin-silver`:`tin-rust`,tank:!1,stairHead:!1,stubs:!1}:{kind:`house`,storeys:a,walls:o,roof:`flat`,tank:n()<.7,stairHead:a>=2&&n()<.75,stubs:a>=2&&n()<.18}}function pt(e,t,n){let r=G(7900+n);if(t<=1&&e<60)return{kind:`hut`,storeys:1,walls:r()<.5?`tin`:`brick`,roof:r()<.6?`tin-silver`:`tin-rust`,tank:!1,stairHead:!1,stubs:!1};let i=r();return{kind:`house`,storeys:Math.max(1,Math.round(t)),walls:i<.12?`brick`:dt[Math.floor(r()*dt.length)]??0,roof:`flat`,tank:r()<.8,stairHead:t>=2&&r()<.85,stubs:t>=2&&t<=5&&r()<.12}}function mt(e){let t={cx:0,cy:0,length:0,width:0,angle:0},n=1/0;for(let r=0;r<e.length;r++){let i=e[r],a=e[(r+1)%e.length];if(!i||!a)continue;let o=Math.atan2(a[1]-i[1],a[0]-i[0]),s=Math.cos(o),c=Math.sin(o),l=1/0,u=-1/0,d=1/0,f=-1/0;for(let t of e){let e=t[0]*s+t[1]*c,n=-t[0]*c+t[1]*s;l=Math.min(l,e),u=Math.max(u,e),d=Math.min(d,n),f=Math.max(f,n)}let p=(u-l)*(f-d);if(p<n){n=p;let e=(l+u)/2,r=(d+f)/2,i=e*s-r*c,a=e*c+r*s,m=u-l>=f-d;t={cx:i,cy:a,length:m?u-l:f-d,width:m?f-d:u-l,angle:(m?o:o+Math.PI/2)*180/Math.PI}}}return t}function ht(e){let t=mt(e);return Math.abs(Ee(e))>=.9*t.length*t.width}var gt={u1:(3-Z.width)/2/3,u2:(3+Z.width)/2/3,v1:Z.sill/3.2,v2:(Z.sill+Z.height)/3.2},_t=[[1,1,1],[1,1,1],[1.12,1.1,1.06],[1.12,1.1,1.06],[.78,.76,.72],[.86,.85,.82],[1.05,.7,.58],[.86,.98,.88]],vt=[`#1b1d1f`,`#1b1d1f`,`#1b1d1f`,`#24476b`,`#2f5f8f`,`#d9d6cb`],yt=[`#9a9d9e`,`#8c9092`,`#a7a59d`,`#4d6f8f`,`#4f7a5a`,`#8f3b31`],bt=[`#d23a2e`,`#1f8a4c`,`#1f5fa8`,`#f0c02a`,`#f4f2ea`,`#e2712b`,`#b0306a`,`#2a9bb0`];function xt(e,t,r=null){let i=[],a=e=>(i.push(e),e),s=new oe,c=Fe(711),u=Le(ut,712,c.map,r?Z:Ie);a(c.map),c.normalMap&&a(c.normalMap),u.normalMap&&a(u.normalMap);let d=e=>{a(e),e.repeat.set(4/3,1);let t=lt(new D({map:e,roughness:.95}),3);return u.normalMap&&(t.normalMap=u.normalMap),r?.evening&&re(t,r.evening,gt),a(t)},m=u.maps.map(d),g=u.brickMap?d(u.brickMap):a(new D({color:`#8f4f3a`,roughness:.95})),_=(e,t,n)=>{let r=je(e,t);a(r.map),r.normalMap&&a(r.normalMap),n&&(r.map.repeat.set(4,1),r.normalMap?.repeat.set(4,1));let i=new D({map:r.map,roughness:.55,metalness:.45,side:2});return r.normalMap&&(i.normalMap=r.normalMap),a(i)},v={"tin-silver":_([172,176,174],721,!1),"tin-rust":_([142,92,64],722,!1),"tin-blue":_([104,126,140],723,!1),"sheet-pale":_([200,202,198],724,!1),"sheet-blue":_([84,116,146],725,!1)},y=_([150,148,140],726,!0),S=Pe(727,150);a(S.map),S.normalMap&&a(S.normalMap),S.map.repeat.set(1/8,1/8),S.normalMap?.repeat.set(1/8,1/8);let ee=a(st(new D({map:S.map,roughness:.95})));S.normalMap&&(ee.normalMap=S.normalMap);let C=a(new D({color:`#a9a69c`,roughness:.95})),E=a(new D({color:`#ffffff`,roughness:.5})),te=a(new D({color:`#8d8a82`,roughness:.9}));ee.vertexColors=!0;let A=new Map,j=(e,t)=>{let n=A.get(e)??[];n.push(t.index?t.toNonIndexed():t),t.index&&t.dispose(),A.set(e,n)},ne=[],M=new T(`#1b1d1f`),N=[],ie=[],P=[[],[],[]],ae=[],se=[],I=[],L=[],ce=new o(0,1,0);function R(e,t,n,r,i){let a=t.walls===`brick`?[150,92,70]:ut[typeof t.walls==`number`?t.walls:0]??[214,208,194],s=new T().setRGB(Math.min(1,a[0]/255*1.06),Math.min(1,a[1]/255*1.06),Math.min(1,a[2]/255*1.06),l),c=e.length,u=e.width,d=(e,t,i,a,c,l)=>{let u=n(e,t);u.y=i,L.push({m:new f().compose(u,r,new o(a,c,l)),c:s})},p=i(),m=p<.3?0:.35+.6*p,h=Math.max(1,Math.floor(c/3.4));for(let e=1;e<t.storeys;e++){let t=e*3.1;d(0,u/2+.2,t,c+.8,.16,.45),d(0,-(u/2+.2),t,c+.8,.16,.45),d(c/2+.2,0,t,.45,.16,u+.8),d(-(c/2+.2),0,t,.45,.16,u+.8);for(let e of[1,-1])for(let n=0;n<h;n++){if(i()>=m)continue;let r=-c/2+(n+.5)*c/h,a=Math.min(2.8,c/h-.4);d(r,e*(u/2+.55),t+.06,a,.14,1.1),d(r,e*(u/2+1.06),t+.56,a,1,.1)}}}function le(e,t,n,r,i){let a=e.length,s=e.width,c=[{u:0,v:s/2,len:a,long:!0,out:1},{u:0,v:-s/2,len:a,long:!0,out:-1},{u:a/2,v:0,len:s,long:!1,out:1},{u:-a/2,v:0,len:s,long:!1,out:-1}];for(let e of c){if(e.len<4)continue;let a=e.long?t(e.u,e.v+e.out*2):t(e.u+e.out*2,e.v);if(!i([a.x,-a.z],6))continue;let s=Math.max(1,Math.floor(e.len/3.2)),c=e.len/s,l=c-.4,u=0;for(let i=0;i<s;i++){let a=-e.len/2+(i+.5)*c,d=n=>e.long?t(a,e.v+e.out*n):t(e.u+e.out*n,a),p=(t,r,i,a,s)=>{let c=d(t);return c.y=r,new f().compose(c,n,e.long?new o(i,a,s):new o(s,a,i))};if(r()<.55)ie.push(p(.03,1.1,l,2.2,.08));else{let e=new T(yt[Math.floor(r()*yt.length)]??`#9a9d9e`);N.push({m:p(.05,1.1,l,2.2,.08),c:e})}if(u>0){u--;continue}if(r()<.12)continue;let m=i+1<s&&r()<.3?2:1;u=m-1;let h=m*c-.3,g=(m-1)*c*.5,_=e.long?t(a+g,e.v+e.out*.18):t(e.u+e.out*.18,a+g);_.y=2.55+r()*.06;let v=new f().compose(_,n,e.long?new o(h,.78,.06):new o(.06,.78,h)),y=new T(bt[Math.floor(r()*bt.length)]??`#d23a2e`);P[Math.floor(r()*P.length)]?.push({m:v,c:y})}}}e.forEach((e,n)=>{let i=Math.abs(Ee(e));if(i<8)return;let a=t?.[n]??ft(i,n),s=G(7800+n),c=mt(e),u=a.walls===`tin`?y:a.walls===`brick`?g:m[a.walls]??C;if(a.roof!==`flat`){let t=a.kind===`shed`?7+s()*2:a.kind===`hut`?2.5+s()*.4:3.1,n=a.walls===`tin`?1:3.1;if(!ht(e)){j(u,tt(e,0,t,n)),j(v[a.roof],nt(e,t));return}let r=Math.min(a.kind===`shed`?4:2.2,c.width*(a.kind===`shed`?.12:.28));j(u,tt(rt(c,0),0,t,n));let{roof:i,gables:o}=ot(c,t,r);j(v[a.roof],i),j(a.walls===`tin`?y:v[a.roof],o);return}let d=a.storeys*3.1;j(u,tt(e,0,d,3.1,0,!1,r?s()*60:0));let h=nt(e,d),_=r?_t[Math.floor(G(5100+n)()*_t.length)]??[1,1,1]:[1,1,1],b=h.getAttribute(`position`).count,x=new Float32Array(b*3);for(let e=0;e<b;e++)x.set(_,e*3);h.setAttribute(`color`,new F(x,3)),j(ee,h),j(C,tt(e,d,d+.9,3.1)),j(C,tt(e,d,d+.9,3.1,-.15,!0));let S=c.angle*Math.PI/180,w=new p().setFromAxisAngle(ce,S),E=(e,t)=>new o(c.cx+Math.cos(S)*e-Math.sin(S)*t,0,-(c.cy+Math.sin(S)*e+Math.cos(S)*t)),te=r!==null&&ht(e)&&Math.hypot(c.cx,c.cy)<=r.detailRadius;if(te&&a.storeys>=3&&R(c,a,E,w,s),te&&r?.street&&a.storeys>=2&&le(c,E,w,G(6100+n),r.street),a.stairHead){let e=E(c.length*(s()-.5)*.5,c.width*(s()-.5)*.4);e.y=d+1.3,se.push(new f().compose(e,w,new o(3,2.6,3.2)))}if(a.tank){let e=E(c.length*(s()-.5)*.6,c.width*(s()-.5)*.5);e.y=d+(a.stairHead?2.6:0)+.8,ne.push({m:new f().compose(e,w,new o(1,1,1)),c:M})}if(r){let t=G(5300+n),r=c.length*c.width>120?Math.floor(t()*3):0;for(let e=0;e<r;e++){let e=E(c.length*(t()-.5)*.7,c.width*(t()-.5)*.6);e.y=d+.8;let n=new T(vt[Math.floor(t()*vt.length)]??`#1b1d1f`),r=.8+t()*.4;ne.push({m:new f().compose(e,w,new o(r,1,r)),c:n})}if(a.storeys>=3&&ht(e)&&t()<.3){let e=3+Math.floor(t()*6),n=t()<.5?1:-1;for(let r=0;r<e;r++){let i=E(-c.length/2+1+(r+.5)*(c.length-2)/e,n*(c.width/2-.8)),a=.5+t()*.5;i.y=d+a*.5;let s=new T().setHSL(.22+t()*.1,.45,.22+t()*.12,l);ae.push({m:new f().compose(i,w,new o(a,a,a)),c:s})}}}if(a.stubs)for(let[e,t]of[[-.5,-.5],[.5,-.5],[.5,.5],[-.5,.5],[0,-.5],[0,.5]]){let n=E(e*(c.length-.6),t*(c.width-.6));n.y=d+.6,I.push(new f().compose(n,w,new o(.3,1.2,.3)))}});for(let[e,t]of A){let n=k(t);for(let e of t)e.dispose();if(!n)continue;n.computeVertexNormals();let r=new O(a(n),e);r.castShadow=r.receiveShadow=!0,s.add(r)}let z=a(new w(1,1,1)),B=a(new b(.7,.7,1.6,14)),V=(e,t,r)=>{if(r.length===0)return;let i=new n(e,t,r.length);r.forEach((e,t)=>i.setMatrixAt(t,e)),i.castShadow=i.receiveShadow=!0,i.computeBoundingSphere(),s.add(i)},H=(e,t,r,i=!0)=>{if(r.length===0)return;let a=new n(e,t,r.length);r.forEach((e,t)=>{a.setMatrixAt(t,e.m),a.setColorAt(t,e.c)}),a.castShadow=i,a.receiveShadow=!0,a.computeBoundingSphere(),s.add(a)};if(H(B,E,ne),N.length+ie.length>0){let e=a(Me(731));H(z,a(new D({map:e,roughness:.5,metalness:.35})),N,!1);let t=a(new D({color:`#221e1a`,roughness:.9}));r?.evening&&x(t,r.evening,1,[1,.78,.5]),V(z,t,ie)}if(P.forEach((e,t)=>{if(e.length===0)return;let n=a(Ne(741+t)),i=a(new D({map:n,roughness:.55}));r?.evening&&x(i,r.evening,.8),H(z,i,e,!1)}),ae.length>0&&H(a(new h(.55,0)),a(new D({roughness:.9,flatShading:!0})),ae),L.length>0){let e=a(new D({roughness:.92})),t=new n(z,e,L.length);L.forEach((e,n)=>{t.setMatrixAt(n,e.m),t.setColorAt(n,e.c)}),t.castShadow=t.receiveShadow=!0,t.computeBoundingSphere(),s.add(t)}return V(z,C,se),V(z,te,I),{group:s,dispose(){for(let e of i)e.dispose()}}}function $(e){let t=e.map(({size:e,at:t,shade:n})=>{let r=new w(...e).translate(...t);r.deleteAttribute(`uv`);let i=r.getAttribute(`position`).count;return r.setAttribute(`color`,new F(Array(i*3).fill(n),3)),r}),n=k(t)??new w(1,1,1);for(let e of t)e.dispose();return n}function St(e){switch(e){case`car`:return $([{size:[4.3,.75,1.75],at:[0,.6,0],shade:1},{size:[2.3,.6,1.6],at:[-.25,1.27,0],shade:.28},{size:[3.6,.32,1.8],at:[0,.18,0],shade:.12}]);case`cng`:return $([{size:[2.6,1.05,1.3],at:[0,.95,0],shade:1},{size:[2.4,.1,1.38],at:[-.05,1.53,0],shade:.2},{size:[2.2,.35,1.3],at:[0,.22,0],shade:.12}]);case`rickshaw`:return $([{size:[.66,.66,.05],at:[-.35,.33,.5],shade:.1},{size:[.66,.66,.05],at:[-.35,.33,-.5],shade:.1},{size:[.6,.6,.05],at:[.9,.3,0],shade:.1},{size:[1.3,.06,.06],at:[.3,.55,0],shade:.15},{size:[.4,.05,.9],at:[.05,.45,0],shade:.3},{size:[.62,.3,.95],at:[-.38,.78,0],shade:.45},{size:[.12,.55,.95],at:[-.7,1.05,0],shade:.45},{size:[.7,.55,1],at:[-.5,1.4,0],shade:1},{size:[.26,.08,.16],at:[.62,.98,0],shade:.1},{size:[.05,.4,.05],at:[.62,.75,0],shade:.15}]);case`bus`:return $([{size:[10.5,2.3,2.5],at:[0,1.65,0],shade:1},{size:[10.55,.85,2.53],at:[0,2.15,0],shade:.22},{size:[9.4,.55,2.52],at:[0,.32,0],shade:.12}])}}function Ct(){return{clothes:$([{size:[.2,.8,.34],at:[0,.4,0],shade:.55},{size:[.24,.6,.42],at:[0,1.1,0],shade:1}]),skin:$([{size:[.2,.22,.18],at:[.01,1.52,0],shade:1},{size:[.21,.06,.19],at:[0,1.64,0],shade:.18},{size:[.08,.1,.08],at:[0,.78,.24],shade:1},{size:[.08,.1,.08],at:[0,.78,-.24],shade:1}])}}var wt=[`#f2f0e8`,`#f2f0e8`,`#d9cfb8`,`#7fa6c9`,`#2c3e5c`,`#6b2430`,`#2f6b4f`,`#c2307a`,`#e07a2a`,`#1f8f8f`,`#e4c23a`,`#1c1c1e`,`#1c1c1e`,`#8a8f96`,`#b5523b`],Tt=[`#8d5a3c`,`#a0694a`,`#7a4b33`,`#b07a58`,`#6b4230`];function Et(e,t,r,i){if(e.length===0)return[];let a=new n(r.clothes,i,e.length),s=new n(r.skin,i,e.length),c=new p,l=new o(0,1,0);e.forEach((e,n)=>{c.setFromAxisAngle(l,e.turn);let r=e.height/1.67,i=new f().compose(new o(e.x,t,-e.y),c,new o(r,r,r));a.setMatrixAt(n,i),s.setMatrixAt(n,i),a.setColorAt(n,new T(wt[Math.floor(e.tone*wt.length)%wt.length]??`#f2f0e8`)),s.setColorAt(n,new T(Tt[Math.floor(e.skin*Tt.length)%Tt.length]??`#8d5a3c`))});for(let e of[a,s])e.castShadow=!0,e.computeBoundingSphere();return[a,s]}function Dt(e,t){let n=e=>new T(e[Math.floor(t*e.length)%e.length]??e[0]??`#cccccc`);switch(e){case`car`:return n([`#e9e9e6`,`#e9e9e6`,`#e9e9e6`,`#b9bcbf`,`#b9bcbf`,`#1c1d20`,`#1c1d20`,`#6d7176`,`#8a1f22`,`#23406b`]);case`cng`:return n([`#2f7a3c`,`#2f7a3c`,`#2f7a3c`,`#3c8a46`]);case`rickshaw`:return n([`#2a4f9a`,`#b8312f`,`#d8a420`,`#2f8f5b`,`#6a2d84`]);case`bus`:return n([`#b42a28`,`#2b6c3a`,`#2b4f8c`,`#d4c9a8`])}}function Ot(e,t,r){let i=r(new D({vertexColors:!0,roughness:.45,metalness:.25})),a=[],s=new o(0,1,0),c=new p;for(let l of[`car`,`cng`,`rickshaw`,`bus`]){let u=e.filter(e=>e.kind===l);if(u.length===0)continue;let d=new n(r(St(l)),i,u.length);u.forEach((e,n)=>{c.setFromAxisAngle(s,e.turn),d.setMatrixAt(n,new f().compose(new o(e.x,t,-e.y),c,new o(1,1,1))),d.setColorAt(n,Dt(l,e.tone))}),d.castShadow=!0,d.computeBoundingSphere(),a.push(d)}return a}function kt(e){let t=Ct();return e(t.clothes),e(t.skin),{shapes:t,mat:e(new D({vertexColors:!0,roughness:.85}))}}var At=`#bcc6cc`;function jt(t,n,r){let i=new I;i.scale.setScalar(r.skyScale);let a=i.material.uniforms;a.turbidity&&(a.turbidity.value=7),a.rayleigh&&(a.rayleigh.value=1.4),a.mieCoefficient&&(a.mieCoefficient.value=.006),a.mieDirectionalG&&(a.mieDirectionalG.value=.8),a.sunPosition&&a.sunPosition.value.copy(r.sunDirection),t.add(i);let o=new C(n),s=new m,c=new I;c.scale.setScalar(6e3);for(let e of Object.keys(a)){let t=a[e],n=c.material.uniforms[e];t&&n&&(n.value=t.value)}let l=c.material.uniforms.showSunDisc;l&&(l.value=0),s.add(c);let u=new E(5e3,24),d=new e({color:new T(.45,.41,.36)}),f=new O(u,d);f.rotation.x=-Math.PI/2,f.position.y=-5,s.add(f);let p=o.fromScene(s,0,1,2e4);c.geometry.dispose(),c.material.dispose(),u.dispose(),d.dispose(),o.dispose(),t.environment=p.texture;let h=r.environment??.08;t.environmentIntensity=h;let g=new S(At,r.hazeFrom,r.hazeTo);t.fog=g;let _=r.sunDirection.clone(),v=te(_);return{setEvening(e){a.sunPosition?.value.copy(e?v:_),a.rayleigh&&(a.rayleigh.value=e?3:1.4),a.turbidity&&(a.turbidity.value=e?3:7),a.mieCoefficient&&(a.mieCoefficient.value=e?.004:.006),g.color.set(e?j.haze:At),t.environmentIntensity=e?h*j.environment:h},dispose(){t.remove(i),i.geometry.dispose(),i.material.dispose(),p.texture.dispose(),t.environment===p.texture&&(t.environment=null),t.fog=null}}}var Mt=[`#d6d0c2`,`#ded0b0`,`#cfc7b8`,`#bfc4c2`,`#d8c4ae`,`#c9c4b8`,`#b7b2a6`,`#e0dbd0`];function Nt(e,t,n){let r=document.createElement(`canvas`);r.width=r.height=n;let i=r.getContext(`2d`);if(!i)return r;let a=2*t/n,o=e=>[(e[0]+t)/a,(t-e[1])/a],s=e=>e/a,c=e=>{i.beginPath(),e.forEach((e,t)=>{let[n,r]=o(e);t===0?i.moveTo(n,r):i.lineTo(n,r)}),i.closePath()},l=e=>{i.beginPath(),e.forEach((e,t)=>{let[n,r]=o(e);t===0?i.moveTo(n,r):i.lineTo(n,r)})},u=document.createElement(`canvas`);u.width=u.height=512;let d=u.getContext(`2d`);if(d){let e=d.createImageData(512,512);for(let t=0;t<512;t++)for(let n=0;n<512;n++){let r=q(n/512,t/512,24,4,611),i=(t*512+n)*4,a=.86+.28*r;e.data[i]=146*a,e.data[i+1]=138*a,e.data[i+2]=122*a,e.data[i+3]=255}d.putImageData(e,0,0),i.imageSmoothingEnabled=!0,i.drawImage(u,0,0,n,n)}i.lineJoin=`round`,i.fillStyle=i.strokeStyle=`#a7a194`,i.lineWidth=s(7);for(let t of e.buildings)c(t.outline),i.fill(),i.stroke();e.plot&&(c(e.plot),i.fillStyle=`#aca698`,i.fill());for(let t of e.green)c(t.outline),i.fillStyle=t.kind===`pitch`?`#6b8a42`:`#5c7838`,i.fill();i.fillStyle=`#3f5658`;for(let t of e.water)c(t),i.fill();i.lineCap=`round`;let f=[...e.roads].sort((e,t)=>e.width-t.width);for(let e of f)e.kind.startsWith(`water-`)||(l(e.path),i.strokeStyle=e.width>=6?`#b3ada0`:`#9d978a`,i.lineWidth=s(e.width+(e.width>=6?3.5:1)),i.stroke());for(let e of f)l(e.path),i.strokeStyle=e.kind.startsWith(`water-`)?`#3f5658`:e.width>=6?`#47484b`:`#6e6a63`,i.lineWidth=s(e.width),i.stroke();i.setLineDash([s(3),s(6)]),i.strokeStyle=`rgba(225,221,208,0.75)`,i.lineWidth=Math.max(1,s(.18));for(let e of f)e.width<10||e.kind.startsWith(`water-`)||(l(e.path),i.stroke());i.setLineDash([]);let p=document.createElement(`canvas`);p.width=p.height=n;let m=p.getContext(`2d`);if(m){m.fillStyle=`rgb(40,34,26)`;for(let t of e.buildings)m.beginPath(),t.outline.forEach((e,t)=>{let[n,r]=o(e);t===0?m.moveTo(n,r):m.lineTo(n,r)}),m.closePath(),m.fill();i.save(),i.filter=`blur(${Math.max(1,s(1.6))}px)`,i.globalAlpha=.55,i.drawImage(p,0,0),i.restore()}return r}function Pt(e,t,n){let r=document.createElement(`canvas`);r.width=r.height=n;let i=r.getContext(`2d`);if(!i)return r;let a=2*t/n;i.fillStyle=`#5f5d58`,i.fillRect(0,0,n,n);for(let n of e)i.save(),i.translate((n.x+t)/a,(t-n.y)/a),i.rotate(-n.turn),i.fillStyle=n.tone<.5?`#8a8476`:`#958f81`,i.fillRect((-n.length/2-2)/a,(-n.width/2-2)/a,(n.length+4)/a,(n.width+4)/a),i.restore();return r}function Ft(e){let t=new A(e);return t.colorSpace=l,t.anisotropy=8,t.minFilter=r,t.magFilter=i,t}function It(e){let t=new D({roughness:.92});return t.onBeforeCompile=t=>{t.uniforms.cityEvening=e,t.vertexShader=t.vertexShader.replace(`#include <common>`,`#include <common>
varying vec3 vFarLocal;
varying vec3 vFarNormal;
varying vec3 vFarSize;`).replace(`#include <begin_vertex>`,`#include <begin_vertex>
  vFarLocal = position;
  vFarNormal = normal;
  vFarSize = vec3( length( instanceMatrix[ 0 ].xyz ), length( instanceMatrix[ 1 ].xyz ), length( instanceMatrix[ 2 ].xyz ) );`),t.fragmentShader=t.fragmentShader.replace(`#include <common>`,`#include <common>\nvarying vec3 vFarLocal;\nvarying vec3 vFarNormal;\nvarying vec3 vFarSize;\nuniform float cityEvening;\n${N}`).replace(`#include <emissivemap_fragment>`,`#include <emissivemap_fragment>
  // In the evening about half the windows light, and every shop.
  if ( cityEvening > 0.0 && abs( vFarNormal.y ) < 0.5 ) {
    float along = abs( vFarNormal.x ) > 0.5 ? ( vFarLocal.z + 0.5 ) * vFarSize.z : ( vFarLocal.x + 0.5 ) * vFarSize.x;
    float up = ( vFarLocal.y + 0.5 ) * vFarSize.y;
    float bay = fract( along / 3.0 );
    float storey = fract( up / 3.1 );
    float pane = step( 0.22, bay ) * step( bay, 0.78 ) * step( 0.3, storey ) * step( storey, 0.78 );
    float shop = 1.0 - step( 3.1, up );
    // Which window: its bay and storey, and which block (by its size) and face.
    vec2 cell = vec2( floor( along / 3.0 ), floor( up / 3.1 ) ) + vFarSize.xz * 7.13 + vFarNormal.xz * 3.7;
    totalEmissiveRadiance += eveningWindow( cell ) * pane * ( 1.0 - shop ) * 0.8 * cityEvening;
    totalEmissiveRadiance += vec3( 1.0, 0.7, 0.4 ) * shop * step( 0.4, storey ) * step( storey, 0.85 ) * 0.35 * cityEvening;
  }`).replace(`#include <color_fragment>`,`#include <color_fragment>
  if ( abs( vFarNormal.y ) > 0.5 ) {
    // A flat roof: grey concrete, darker than the walls.
    diffuseColor.rgb = vec3( 0.36, 0.35, 0.33 );
  } else {
    float along = abs( vFarNormal.x ) > 0.5 ? ( vFarLocal.z + 0.5 ) * vFarSize.z : ( vFarLocal.x + 0.5 ) * vFarSize.x;
    float up = ( vFarLocal.y + 0.5 ) * vFarSize.y;
    float bay = fract( along / 3.0 );
    float storey = fract( up / 3.1 );
    float pane = step( 0.22, bay ) * step( bay, 0.78 ) * step( 0.3, storey ) * step( storey, 0.78 );
    float shop = 1.0 - step( 3.1, up );
    diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.09, 0.1, 0.11 ), pane * ( 1.0 - shop ) * 0.85 );
    diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.2, 0.19, 0.18 ), shop * 0.7 );
    // Grime gathers toward the foot of the wall.
    diffuseColor.rgb *= 0.8 + 0.2 * smoothstep( 0.0, 12.0, up );
  }`)},t.customProgramCacheKey=()=>`city-far-block`,t}function Lt(){return $([{size:[.24,9,.24],at:[0,4.5,0],shade:1},{size:[.12,.12,1.5],at:[0,8.35,0],shade:.8}])}function Rt(e,t,n,r){let i=[];for(let[a,o]of t){let t=e[a],s=e[o];if(!t||!s)continue;let c=Math.hypot(s.x-t.x,s.y-t.y);if(c<1)continue;let l=-(s.y-t.y)/c,u=(s.x-t.x)/c,d=[{off:-.65,h:8.35,sag:.35},{off:0,h:8.35,sag:.4},{off:.65,h:8.35,sag:.35}],f=Math.floor(r()*4);for(let e=0;e<f;e++)d.push({off:(r()-.5)*.8,h:7.2+r()*1,sag:.6+r()*1.4});for(let e of d){let r=e.sag*(c/30),a=t.x+l*e.off,o=t.y+u*e.off,d=e.h;for(let c=1;c<=8;c++){let f=c/8,p=t.x+(s.x-t.x)*f+l*e.off,m=t.y+(s.y-t.y)*f+u*e.off,h=e.h-r*4*f*(1-f);i.push(a,n+d,-o,p,n+h,-m),a=p,o=m,d=h}}}let a=new M;return a.setAttribute(`position`,new F(i,3)),a}function zt(e,t,r,i){let a=new Map;for(let e of r){let t=`${Math.floor(e.m.elements[12]/i)},${Math.floor(e.m.elements[14]/i)}`,n=a.get(t)??[];n.push(e),a.set(t,n)}return[...a.values()].map(r=>{let i=new n(e,t,r.length);return r.forEach((e,t)=>{i.setMatrixAt(t,e.m),i.setColorAt(t,e.c)}),i.computeBoundingSphere(),i})}var Bt=new p().setFromAxisAngle(new o(1,0,0),-Math.PI/2);function Vt(){let e=document.createElement(`canvas`);e.width=e.height=128;let t=e.getContext(`2d`);if(t){let e=t.createRadialGradient(64,64,0,64,64,64);e.addColorStop(0,`rgba(255,255,255,1)`),e.addColorStop(.35,`rgba(255,255,255,0.55)`),e.addColorStop(1,`rgba(255,255,255,0)`),t.fillStyle=e,t.fillRect(0,0,128,128)}let n=new A(e);return n.colorSpace=l,n}function Ht(t,n,r){return new e({map:t,color:n,transparent:!0,opacity:r,blending:2,depthWrite:!1,fog:!1,polygonOffset:!0,polygonOffsetFactor:-2,polygonOffsetUnits:-2})}function Ut(e,t,r){let i=new n(e,t,Math.max(r.length,1));return i.count=r.length,r.forEach((e,t)=>i.setMatrixAt(t,e)),i.computeBoundingSphere(),i}function Wt(){return new Promise(e=>requestAnimationFrame(()=>e()))}async function Gt(r){let i=[],a=e=>(i.push(e),e),s=new oe,c=[],{data:l,site:m,extent:h,groundY:_}=r,b=r.evening??ne(),S=new oe;S.visible=!1;let C=r.light?r.farOuter*.7:r.farOuter,E=a(Be(613)),te=a(Ft(Nt(l,h,r.light?1536:2048))),k=r.cut??m,A={x1:k.x1-3,x2:k.x2+3,y1:k.y1-3,y2:k.y2+3},j=new O(a(new d(2*h,2*h)),a(He(te,E,2*h,A)));j.rotation.x=-Math.PI/2,j.position.y=_,j.receiveShadow=!0,s.add(j),c.push(j),await Wt();let M=fe(r.mappedRadius+8,C,r.light?2:1),N=C*1.25,re=a(Ft(Pt(M,N,1024))),ie={x1:-h,x2:h,y1:-h,y2:h},P=new O(a(new d(2*N,2*N)),a(He(re,E,2*N,ie)));P.rotation.x=-Math.PI/2,P.position.y=_-.05,s.add(P),c.push(P),await Wt();let F=a(new D({color:`#2f4446`,roughness:.12,metalness:0}));for(let e of l.water){let n=new t(e.map(e=>new y(e[0],e[1]))),r=a(new v(n)),i=new O(r,F);i.rotation.x=-Math.PI/2,i.position.y=_+.04,i.receiveShadow=!0,s.add(i),c.push(i)}if(l.plot&&l.plot.length>=3){let e=new t(l.plot.map(e=>new y(e[0],e[1])));e.holes.push(new u([new y(k.x1,k.y1),new y(k.x2,k.y1),new y(k.x2,k.y2),new y(k.x1,k.y2)]));let n=a(ee(new D({color:`#aca698`,roughness:.92}),`masonry`,{tile:1,groundY:_})),r=new O(a(new v(e)),n);r.rotation.x=-Math.PI/2,r.position.y=_+.02,r.receiveShadow=!0,s.add(r),c.push(r)}await Wt();let se=l.buildings.map(e=>e.outline),I=xt(se,l.buildings.map((e,t)=>{let n=Math.abs(ce(e.outline));return pt(n,le(n,e.levels,t),t)}),{detailRadius:r.light?0:300,street:ye(l),evening:b});i.push(I),I.group.position.y=_,s.add(I.group),await Wt();let R=L(4400),z=ue(l,m,r.light?2:1).map(e=>{let t=R()<.08,n=t?3.2+R()*1.2:2+R()*2.2;return{x:e[0],y:e[1],palm:t,w:n,h:n*(.75+R()*.2),top:t?8+R()*4:3.5+n*1.1+R()*1.5,turn:R()*Math.PI*2,tone:R()}});for(let e of Xe(z,a))e.castShadow=!0,e.position.y=_,s.add(e);await Wt(),await Wt();let B=pe(l,m,r.light?2:1),V=[...B,...Te(l,m)];for(let e of Ot(V,_,a))s.add(e);let{poles:H,spans:de}=me(l,m);if(H.length>0){let e=a(Lt()),t=a(new D({color:`#8d8a83`,roughness:.9})),r=new n(e,t,H.length),i=new Map;for(let[e,t]of de){let n=H[e],r=H[t];if(!n||!r)continue;let a=Math.atan2(r.y-n.y,r.x-n.x);i.has(e)||i.set(e,a),i.has(t)||i.set(t,a)}let c=new p;H.forEach((e,t)=>{c.setFromAxisAngle(new o(0,1,0),i.get(t)??0),r.setMatrixAt(t,new f().compose(new o(e.x,_,-e.y),c,new o(1,1,1)))}),r.castShadow=!0,r.computeBoundingSphere(),s.add(r);let l=a(Rt(H,de,_,L(4700))),u=new g(l,a(new ae({color:`#1d1d1f`})));s.add(u)}let U=he(H),ge=a(Vt());if(U.length>0){let e=new p,t=new o(0,1,0),n=U.map(n=>new f().compose(new o(n.x,_,-n.y),e.setFromAxisAngle(t,n.turn),new o(1,1,1))),r=Ut(a(new w(1.5,.08,.08).translate(-.7,8.55,0)),a(new D({color:`#8d8a83`,roughness:.9})),n),i=a(x(new D({color:`#d9d5ca`,roughness:.6}),b,2.2,[1,.72,.38])),c=Ut(a(new w(.55,.14,.26).translate(0,8.5,0)),i,n);s.add(r,c),S.add(Ut(a(new d(18,18)),a(Ht(ge,`#ffa648`,.42)),U.map(e=>new f().compose(new o(e.x+Math.cos(e.turn),_+.09,-(e.y+Math.sin(e.turn))),Bt,new o(1,1,1)))))}let ve=_e(B);if(ve.length>0){let t=a(new w(.22,.14,.22)),n=a(new e({color:`#fff1d0`})),r=a(new e({color:`#ff2a18`}));for(let e of[`head`,`tail`]){let i=ve.filter(t=>t.kind===e);S.add(Ut(t,e===`head`?n:r,i.map(e=>new f().makeTranslation(e.x,_+e.h,-e.y))))}let i=a(new d(9,4)),s=B.filter(e=>e.kind!==`rickshaw`).map(e=>{let t=new p().setFromAxisAngle(new o(0,1,0),e.turn).multiply(Bt),n=e.kind===`bus`?9.5:e.kind===`car`?6.5:5.5;return new f().compose(new o(e.x+Math.cos(e.turn)*n,_+.1,-(e.y+Math.sin(e.turn)*n)),t,new o(1,1,1))});S.add(Ut(i,a(Ht(ge,`#fff0d0`,.22)),s))}let{shapes:be,mat:xe}=kt(a),we=Se(l,m,320,r.light?2:1);for(let e of Et(we,_,be,xe))s.add(e);let W=new oe,Ee=0;(r.plazas??[]).forEach((e,t)=>{let n=Ce(e.area,e.avoid,e.keepOut??null,Math.round(e.count/(r.light?2:1)),5e3+t);Ee+=n.length;for(let t of Et(n,e.y,be,xe))W.add(t)}),s.add(W);let G=a(new w(1,1,1)),K=a(It(b)),De=new o(0,1,0),q=new p,J=M.map(e=>{let t=e.storeys*3.1;return q.setFromAxisAngle(De,e.turn),{m:new f().compose(new o(e.x,_+t/2,-e.y),q,new o(e.length,t,e.width)),c:new T(Mt[Math.floor(e.tone*Mt.length)%Mt.length]??`#d6d0c2`)}});for(let e of zt(G,K,J,400))s.add(e);return s.add(S),{group:s,ground:c,onSite:W,counts:{buildings:se.length,trees:z.length,far:M.length,vehicles:V.length,poles:H.length,people:we.length+Ee},setEvening(e){b.value=+!!e,S.visible=e},dispose(){for(let e of i)e.dispose()}}}export{jt as addDaylight,Gt as buildCity};