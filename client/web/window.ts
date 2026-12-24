// A small fixed landscape, built once per page. Only consent changes the
// blind, a separate label records delivery. No animation runs at rest.
export function windowScene() {
  return `<svg class="landscape" aria-hidden="true" focusable="false"
    viewBox="0 0 342 184" preserveAspectRatio="xMaxYMax meet" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="mist" x2="1" y2=".3">
        <stop offset="0" stop-color="var(--sky)" stop-opacity="0"/>
        <stop offset="1" stop-color="var(--sky-edge)"/>
      </linearGradient>
      <linearGradient id="day" x1="0" y1="0" x2="0" y2="1">
        <stop stop-color="var(--sun-top)"/><stop offset="1" stop-color="var(--sun-bottom)"/>
      </linearGradient>
      <linearGradient id="veil" x1="0" y1="0" x2=".5" y2="0">
        <stop offset="0" stop-color="var(--sky)"/><stop offset="1" stop-color="var(--sky)" stop-opacity="0"/>
      </linearGradient>
      <pattern id="dots" width="4" height="4" patternUnits="userSpaceOnUse">
        <circle cx="1.5" cy="1.5" r=".65" fill="var(--ink-cat)" opacity=".23"/>
      </pattern>
      <g id="pine"><path d="M0 0L-5 12H-3L-8 21H-6L-11 30H11L6 21H8L3 12H5Z"/><path d="M-1 29H1V34H-1Z"/></g>
      <g id="swift" fill="none" stroke="var(--ink-cat)" stroke-width="1.5" stroke-linecap="round">
        <path d="M-8 0Q-2 -1 0 3Q1 -2 8 -4"/>
      </g>
      <g id="roof"><path d="M0 6L5 0H25L30 6H27V18H2V6Z" fill="var(--house)"/>
        <path fill="var(--roof)" d="M-2 6L4-1H25L32 6ZM4 9H8V14H4ZM12 9H17V14H12ZM20 9H24V17H20Z"/></g>
      <g id="antenna" fill="none" stroke="var(--roof)" stroke-width="1">
        <path d="M0 0V-17M-6-14H2L6-18M-4-10H5"/>
      </g>
      <g id="star" fill="var(--stars)"><path d="M0-3Q.4-.4 3 0Q.4.5 0 3Q-.4.5-3 0Q-.4-.5 0-3"/></g>
    </defs>
    <rect width="342" height="184" fill="url(#mist)"/>
    <g class="sky-body">
      <circle cx="229" cy="80" r="49" fill="var(--sun-top)" opacity=".10"/>
      <circle cx="229" cy="80" r="40" fill="url(#day)"/>
      <circle class="crater" cx="246" cy="68" r="5" fill="var(--sun-top)"/>
      <circle class="crater" cx="235" cy="53" r="3" fill="var(--sun-top)"/>
    </g>
    <g fill="var(--cloud)">
      <path d="M68 60Q73 52 83 54Q91 42 102 50Q103 51 104 53Q117 50 122 60Z"/>
      <path d="M151 86Q156 80 164 81Q172 70 184 77Q197 72 204 80Q215 79 220 86Z"/>
      <path d="M265 57Q271 48 281 50Q294 30 309 48Q320 43 328 57Z"/>
    </g>
    <g class="birds"><use href="#swift" transform="translate(145 45) rotate(8) scale(.87)"/>
      <use href="#swift" transform="translate(160 55) rotate(13) scale(.59)"/></g>
    <g class="starlight"><use href="#star" x="132" y="38"/><use href="#star" x="154" y="61"/>
      <use href="#star" x="285" y="84"/><use href="#star" x="303" y="33"/><use href="#star" x="178" y="24"/></g>
    <g class="rain" stroke="var(--roof)" stroke-width="1.4" stroke-linecap="round" opacity=".54">
      <path d="M212 46l-5 9m24-19-6 11m43-12-4 7m-16 8-8 13m-16 4-4 6m-73-18-6 10m-32 3-4 7m67-37-3 6m120 14-4 7m36 6-9 15"/>
    </g>
    <path fill="var(--distant)" d="M58 161Q94 115 129 111C157 108 158 86 187 91Q208 95 231 105Q260 83 272 83C300 81 329 53 353 53V184H52Z"/>
    <path fill="var(--valley)" d="M5 184C39 176 75 162 97 149Q134 125 155 127C182 128 201 106 218 106C251 104 273 78 308 82Q321 79 342 69V184Z"/>
    <path fill="url(#dots)" d="M68 184C165 140 200 126 239 117Q300 83 342 85V184Z"/>
    <path fill="var(--bay)" d="M104 133Q167 122 232 119L342 112V184H56Z"/>
    <path d="M142 135h27m15-4h57m-76 10h59m-16-5h48M100 157h49m8-7h24m-49 1h13" stroke="var(--cloud)" opacity=".65" stroke-width="1.4"/>
    <path d="M218 122h32m-41 4h29m-18 5h10" stroke="var(--light)" stroke-width="2.5" opacity=".8"/>
    <g fill="var(--hill)"><path d="M23 184C74 180 109 163 131 155Q169 139 201 146Q228 116 256 119C278 112 319 99 342 87V184Z"/>
      <use href="#pine" transform="translate(300 77) scale(.97)"/><use href="#pine" transform="translate(312 71) scale(1.36)"/>
      <use href="#pine" transform="translate(328 60) scale(1.7)"/><use href="#pine" transform="translate(342 75) scale(1.28)"/>
      <use href="#pine" transform="translate(270 92) scale(.8)"/><use href="#pine" transform="translate(135 134) scale(.74)"/></g>
    <use href="#roof" transform="translate(127 152) scale(.72)"/><use href="#roof" transform="translate(153 139)"/>
    <use href="#antenna" transform="translate(161 140) scale(.75)"/>
    <use href="#roof" transform="translate(288 110) scale(1.45)"/><use href="#antenna" transform="translate(307 109)"/>
    <use href="#roof" transform="translate(265 117) scale(1.09)"/>
    <path d="M37 184Q96 180 120 164Q152 143 174 151Q204 155 238 134Q260 111 283 128Q308 132 342 116V184Z" fill="var(--near)"/>
    <path fill="url(#dots)" d="M78 184C116 171 150 149 182 162Q271 145 342 118V184Z"/>
    <g fill="var(--near)">
      <use href="#pine" transform="translate(107 146) scale(.8)"/><use href="#pine" transform="translate(115 139) scale(.96)"/>
      <use href="#pine" transform="translate(332 91) scale(1.44)"/><use href="#pine" transform="translate(322 105) scale(1.14)"/>
    </g>
    <g class="blind">
      <path d="M0-8H342V32H0Z" fill="var(--shade)"/>
      <path d="M0 4H342M0 16H342M0 28H342" stroke="var(--slat)" opacity=".48" stroke-width="1.2"/>
      <path d="M0 31H342V35H0Z" fill="var(--slat)"/>
      <path d="M307 0V35M126 0V35" stroke="var(--slat)" stroke-width="2" opacity=".8"/>
      <path d="M307 34V59" stroke="var(--roof)" stroke-width="1"/>
      <path d="M307 57q3 0 3 5.5v2h-6v-2Q304 57 307 57" fill="var(--roof)"/>
    </g>
    <path fill="url(#veil)" d="M0 0H317V184H0Z"/>
    <g class="friend">
      <path d="M321 180Q329 165 316 159Q306 155 312 148Q318 141 330 151Q344 164 333 180" fill="var(--ink-cat)"/>
      <path fill="var(--ink-cat)" d="M148 184Q156 177 171 174Q172 163 186 158C181 151 181 143 184 132L182 103Q181 99 186 100L211 112Q228 108 245 112L268 99Q273 98 272 104L270 133Q275 147 270 157Q289 155 305 166Q316 171 333 184Z"/>
      <path fill="var(--ears)" d="M188 109L200 115Q193 115 189 123ZM265 108L253 115Q261 115 265 123Z"/>
      <g fill="none" stroke="var(--ink-cat)" stroke-linecap="round" stroke-width="2">
        <path d="M188 147l-22-6m22 12-23 1m102-8 21-6m-21 13 23 1"/>
      </g>
      <g class="eyes" fill="var(--eyes)"><ellipse cx="207" cy="141" rx="4" ry="6.5"/><ellipse cx="244" cy="141" rx="4" ry="6.5"/></g>
      <g class="sleep" fill="none" stroke="var(--eyes)" stroke-width="2.8" stroke-linecap="round">
        <path d="M199 143q6 6 13 0m26 0q6 6 13 0"/></g>
      <path d="M222 148Q220 146 223 146H229Q231 146 230 148L227 151Q226 152 225 151Z" fill="var(--nose)"/>
      <path fill="var(--paw)" d="M178 181q1-12 14-12t14 12Zm68 0q1-12 14-12t14 12Z"/>
      <path d="M188 176v5m7-5v5m61-5v5m7-5v5" stroke="var(--ink-cat)" fill="none" opacity=".45" stroke-linecap="round" stroke-width="1.3"/>
    </g>
    <path d="M116 182H342" stroke="var(--ink-cat)" stroke-width="4"/>
  </svg>`;
}
