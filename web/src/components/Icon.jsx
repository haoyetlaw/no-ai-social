// One consistent icon set (Lucide): 24px grid, even strokes, round joins.
import {
  AtSign, BadgeCheck, Bell, Bookmark, Camera, Check, ChevronLeft, ChevronRight, CirclePlay, Compass, Download,
  Ellipsis, Film, Flag, Grid3x3, Hash, Heart, House, Image, Info, LayoutDashboard, Lock, LogOut, MessageCircle,
  Mic, Pause, Pin, Play, Plus, Repeat2, Reply, Search, Send, Settings, ShieldCheck, Smile, SquarePen, SquarePlus,
  Sticker, Trash2, UserRound, UsersRound, Volume2, VolumeX, X, Paperclip, MessagesSquare,
  Keyboard, ChartBar, Sun, Flame, RotateCcw, Handshake, Quote, BellOff, PinOff, ArrowDown, Sparkles, TrendingUp, PenLine, Hammer, Music, UtensilsCrossed, Mountain, Palette, Shuffle,
  Mail, TriangleAlert, KeyRound, ShieldAlert, ArrowUpRight, ArrowDownRight, RefreshCw, CircleCheck,
  LifeBuoy, CircleHelp, Ticket, Inbox, StickyNote, ChevronDown, BookOpen, ThumbsUp, ThumbsDown, Clock,
  Phone, PhoneOff, Video, VideoOff, MicOff, SwitchCamera, PhoneMissed, PhoneIncoming, PhoneOutgoing, Maximize2, Minimize2, LockKeyhole, LockOpen, Fingerprint,
} from "lucide-react";
import { Crop, RotateCcwSquare, FlipHorizontal2, SlidersHorizontal, Scissors, ImagePlus, Contrast } from "lucide-react";

const MAP = {
  home: [House], homeFill: [House, true], search: [Search], explore: [Compass], reels: [Film],
  messages: [MessagesSquare], create: [SquarePlus], settings: [Settings], admin: [LayoutDashboard],
  heart: [Heart], heartFill: [Heart, true], comment: [MessageCircle], repost: [Repeat2], send: [Send],
  bookmark: [Bookmark], bookmarkFill: [Bookmark, true], more: [Ellipsis], close: [X], back: [ChevronLeft],
  seal: [BadgeCheck, "seal"], pin: [Pin], pinFill: [Pin, true], reply: [Reply], forward: [ChevronRight],
  play: [Play, true], pause: [Pause, true], camera: [Camera], smile: [Smile], compose: [SquarePen], info: [Info],
  lock: [Lock], volume: [Volume2], mute: [VolumeX], grid: [Grid3x3], tag: [UserRound], check: [Check], mic: [Mic],
  image: [Image], plus: [Plus], logout: [LogOut], hash: [Hash], shield: [ShieldCheck], flag: [Flag], trash: [Trash2],
  download: [Download], sticker: [Sticker], users: [UsersRound], at: [AtSign], bell: [Bell], clip: [Paperclip],
  video: [CirclePlay], keyboard: [Keyboard], poll: [ChartBar], sun: [Sun], flame: [Flame], replay: [RotateCcw], handshake: [Handshake], quote: [Quote], bellOff: [BellOff], pinOff: [PinOff], down: [ArrowDown], sparkles: [Sparkles], trending: [TrendingUp], pen: [PenLine], hammer: [Hammer], music: [Music], food: [UtensilsCrossed], mountain: [Mountain], palette: [Palette], shuffle: [Shuffle],
  mail: [Mail], alert: [TriangleAlert], key: [KeyRound], shieldAlert: [ShieldAlert], up: [ArrowUpRight], downRight: [ArrowDownRight], refresh: [RefreshCw], ok: [CircleCheck],
  support: [LifeBuoy], help: [CircleHelp], ticket: [Ticket], inbox: [Inbox], note: [StickyNote], chevronDown: [ChevronDown], book: [BookOpen], thumbUp: [ThumbsUp], thumbDown: [ThumbsDown], clock: [Clock],
  phone: [Phone], phoneOff: [PhoneOff], videoCam: [Video], videoOff: [VideoOff], micOff: [MicOff], flipCam: [SwitchCamera],
  phoneMissed: [PhoneMissed], phoneIn: [PhoneIncoming], phoneOut: [PhoneOutgoing], expand: [Maximize2], shrink: [Minimize2],
  e2ee: [LockKeyhole], unlocked: [LockOpen], fingerprint: [Fingerprint],
};

// The photo and video editors.
Object.assign(MAP, {
  crop: [Crop], rotate: [RotateCcwSquare], flip: [FlipHorizontal2], adjust: [SlidersHorizontal], trim: [Scissors],
  coverImage: [ImagePlus], filters: [Contrast],
});

export default function Icon({ name, size = 24, stroke = 1.75, className = "", label }) {
  const [C, fill] = MAP[name] || [Info];
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  if (fill === "seal") {
    // Solid badge with a paper-coloured tick, for "Vouched human".
    return <C className={`icon ${className}`} size={size} strokeWidth={stroke} fill="currentColor" color="currentColor" {...a11y} />;
  }
  return (
    <C
      className={`icon ${className}`}
      size={size}
      strokeWidth={stroke === 0 ? 1.75 : stroke}
      fill={fill ? "currentColor" : "none"}
      absoluteStrokeWidth={false}
      {...a11y}
    />
  );
}
