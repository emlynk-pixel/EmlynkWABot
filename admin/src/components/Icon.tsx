// Lucide, the EMLYNK design system's only icon set. Screens name an icon by
// what it means here, so changing a glyph touches this file alone.
import {
    ArrowLeft, ArrowUpFromLine, Bell, BellRing, Briefcase, Building2, Calendar, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronsUpDown, ChevronUp, CircleAlert, CircleCheck, CircleCheckBig, CircleX,
    ClipboardCheck, ClipboardList, ClipboardX, Clock, Download, Eye, EyeOff, FileDown, FileText, FileUp, Flag, Folder, FolderArchive, Headset, History, LayoutDashboard, LoaderCircle, Lock, LogOut,
    Mail, Moon, NotebookPen, PanelLeft, Pencil, Phone, PhoneMissed, RefreshCw, RotateCcw, Search, Send, Settings, ShieldCheck, SlidersHorizontal, Stamp, Sun, Trash2, UserCheck, UserCog, UserPlus,
    Users, UserSearch, X, type LucideIcon,
} from "lucide-react";

const ICONS = {
    assignment_late: ClipboardX,
    call: Phone,
    cancel: CircleX,
    check: Check,
    close: X,
    filter: SlidersHorizontal,
    picture_as_pdf: FileDown,
    upload: ArrowUpFromLine,
    check_circle: CircleCheck,
    dark_mode: Moon,
    delete: Trash2,
    edit: Pencil,
    event: Calendar,
    flag: Flag,
    flag_fill: Flag,
    edit_note: NotebookPen,
    phone_missed: PhoneMissed,
    task_alt: CircleCheckBig,
    upload_file: FileUp,
    light_mode: Sun,
    person_add: UserPlus,
    person_search: UserSearch,
    assignment_ind: UserCheck,
    work: Briefcase,
    support_agent: Headset,
    apartment: Building2,
    refresh: RotateCcw,
    schedule: Clock,
    search: Search,
    send: Send,
    summarize: ClipboardList,
    sync: RefreshCw,
    arrow_back: ArrowLeft,
    chevron_left: ChevronLeft,
    chevron_right: ChevronRight,
    dashboard: LayoutDashboard,
    description: FileText,
    error: CircleAlert,
    fact_check: ClipboardCheck,
    group: Users,
    manage_accounts: UserCog,
    history: History,
    local_police: ShieldCheck,
    lock: Lock,
    logout: LogOut,
    mail: Mail,
    panel_left: PanelLeft,
    progress_activity: LoaderCircle,
    settings: Settings,
    visibility: Eye,
    visibility_off: EyeOff,
    notifications: Bell,
    notifications_active: BellRing,
    keyboard_arrow_up: ChevronUp,
    keyboard_arrow_down: ChevronDown,
    unfold_more: ChevronsUpDown,
    download: Download,
    folder: Folder,
    folder_zip: FolderArchive,
    visa_submission: Stamp,
} as const satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

// Lucide has no brand logos, so the WhatsApp mark is drawn here in its style.
export function WhatsAppIcon({ className = "size-4" }: { className?: string }) {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`icon inline-block shrink-0 ${className}`}>
            <path d="M3 21l1.65-3.8a9 9 0 1 1 3.4 2.9L3 21" />
            <path d="M9 10a.5.5 0 0 0 1 0V9a.5.5 0 0 0-1 0v1a5 5 0 0 0 5 5h1a.5.5 0 0 0 0-1h-1a.5.5 0 0 0 0 1" />
        </svg>
    );
}

export function Icon({ name, className = "size-4" }: { name: IconName; className?: string }) {
    const Glyph = ICONS[name];
    return <Glyph aria-hidden="true" className={`icon inline-block shrink-0 ${name === "flag_fill" ? "fill-current" : ""} ${className}`} />;
}
