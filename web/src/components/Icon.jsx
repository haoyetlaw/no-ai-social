// One consistent icon set (Phosphor): 24px grid, soft even strokes, and a matching filled
// version of every icon, used for the active tab and for "on" states like a liked heart.
import {
  ArrowBendUpLeft, ArrowCounterClockwise, ArrowDown, ArrowDownRight, ArrowsClockwise, ArrowUpRight, At, Bell, BellSlash,
  BookmarkSimple, Camera, CaretLeft, CaretRight, ChartBar, ChatCircle, ChatsCircle, Check, CheckCircle, Compass, Copy,
  DotsThree, DownloadSimple, Envelope, FilmSlate, Flag, Flame, ForkKnife, GearSix, GridFour, Hammer, Handshake, Hash,
  Heart, House, Image, Info, Key, Keyboard, Lock, MagnifyingGlass, Microphone, Mountains, MusicNote, NotePencil,
  Palette, PaperPlaneTilt, Paperclip, Pause, PenNib, Play, PlayCircle, Plus, PlusSquare, PushPin, PushPinSlash, Quotes,
  Repeat, SealCheck, ShieldCheck, ShieldWarning, Shuffle, SignOut, Smiley, Sparkle, SpeakerHigh, SpeakerSlash,
  SquaresFour, Star, Sticker, Sun, Trash, TrendUp, UserSquare, Users, Warning, X,
} from "@phosphor-icons/react";
import { CircleHalf, Crop, TextT, ArrowUUpLeft, FlipHorizontal, Globe, ImageSquare, Scissors, SlidersHorizontal } from "@phosphor-icons/react";
import {
  ArrowsIn, ArrowsOut, CameraRotate, Fingerprint, LockKey, LockOpen, MicrophoneSlash, Phone, PhoneIncoming, PhoneOutgoing,
  PhoneSlash, PhoneX, VideoCamera, VideoCameraSlash,
} from "@phosphor-icons/react";
import { Bluetooth, DeviceMobileSpeaker, Headphones } from "@phosphor-icons/react";
import { BookOpen, CaretDown, Clock, Devices, Lifebuoy, Note, Question, ThumbsDown, ThumbsUp, Ticket, Tray, User } from "@phosphor-icons/react";
import { CellSignalHigh, CellSignalSlash, ClosedCaptioning, PersonArmsSpread, ClockCounterClockwise, EyeSlash, Playlist } from "@phosphor-icons/react";

// name -> [component, always filled?]
const MAP = {
  home: [House], homeFill: [House, true], search: [MagnifyingGlass], explore: [Compass], reels: [FilmSlate],
  messages: [ChatsCircle], create: [PlusSquare], settings: [GearSix], admin: [SquaresFour],
  heart: [Heart], heartFill: [Heart, true], comment: [ChatCircle], repost: [Repeat], send: [PaperPlaneTilt],
  bookmark: [BookmarkSimple], bookmarkFill: [BookmarkSimple, true], more: [DotsThree], close: [X], back: [CaretLeft],
  seal: [SealCheck, true], pin: [PushPin], pinFill: [PushPin, true], reply: [ArrowBendUpLeft], forward: [CaretRight],
  play: [Play, true], pause: [Pause, true], camera: [Camera], smile: [Smiley], compose: [NotePencil], info: [Info],
  lock: [Lock], volume: [SpeakerHigh], mute: [SpeakerSlash], grid: [GridFour], tag: [UserSquare], check: [Check], mic: [Microphone],
  image: [Image], plus: [Plus], logout: [SignOut], hash: [Hash], shield: [ShieldCheck], flag: [Flag], trash: [Trash],
  download: [DownloadSimple], sticker: [Sticker], users: [Users], at: [At], bell: [Bell], clip: [Paperclip],
  video: [PlayCircle], playlist: [Playlist], keyboard: [Keyboard], poll: [ChartBar], sun: [Sun], flame: [Flame], replay: [ArrowCounterClockwise],
  handshake: [Handshake], quote: [Quotes], bellOff: [BellSlash], pinOff: [PushPinSlash], down: [ArrowDown], sparkles: [Sparkle],
  trending: [TrendUp], pen: [PenNib], hammer: [Hammer], music: [MusicNote], food: [ForkKnife], mountain: [Mountains],
  palette: [Palette], shuffle: [Shuffle], mail: [Envelope], alert: [Warning], key: [Key], shieldAlert: [ShieldWarning],
  up: [ArrowUpRight], downRight: [ArrowDownRight], refresh: [ArrowsClockwise], ok: [CheckCircle],
  // the photo and video editors
  crop: [Crop], rotate: [ArrowCounterClockwise], flip: [FlipHorizontal], adjust: [SlidersHorizontal], trim: [Scissors],
  coverImage: [ImageSquare], filters: [CircleHalf], text: [TextT], undo: [ArrowUUpLeft],
  // calls and encrypted chats
  phone: [Phone], phoneOff: [PhoneSlash], videoCam: [VideoCamera], videoOff: [VideoCameraSlash], micOff: [MicrophoneSlash], flipCam: [CameraRotate], atEar: [DeviceMobileSpeaker], headphones: [Headphones], bluetooth: [Bluetooth],
  phoneMissed: [PhoneX], phoneIn: [PhoneIncoming], phoneOut: [PhoneOutgoing], expand: [ArrowsOut], shrink: [ArrowsIn],
  e2ee: [LockKey], unlocked: [LockOpen], fingerprint: [Fingerprint],
  // help and support
  support: [Lifebuoy], help: [Question], ticket: [Ticket], inbox: [Tray], note: [Note], chevronDown: [CaretDown],
  book: [BookOpen], thumbUp: [ThumbsUp], thumbDown: [ThumbsDown], clock: [Clock],
  // settings
  devices: [Devices], copy: [Copy], user: [User], globe: [Globe], access: [PersonArmsSpread], cc: [ClosedCaptioning],
  star: [Star, true], archive: [ClockCounterClockwise], signal: [CellSignalHigh], noSignal: [CellSignalSlash], eyeOff: [EyeSlash],
};

/**
 * `stroke` is kept from the old icon set: 2.2 and up draws the bold weight.
 * `filled` draws the solid version, e.g. for the tab you're on.
 */
export default function Icon({ name, size = 24, stroke = 1.75, filled = false, className = "", label }) {
  const [C, fill] = MAP[name] || [Info];
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  const weight = fill || filled ? "fill" : stroke >= 2.2 ? "bold" : "regular";
  return <C className={`icon ${className}`} size={size} weight={weight} {...a11y} />;
}
