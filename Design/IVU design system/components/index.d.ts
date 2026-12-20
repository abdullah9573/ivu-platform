import type * as React from 'react';
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> { variant?: 'primary' | 'secondary' | 'ai' | 'danger'; size?: 'md' | 'lg'; href?: string }
export declare function Button(props: ButtonProps): React.ReactElement;
export interface StatusChipProps { tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'; dot?: boolean; children: React.ReactNode }
export declare function StatusChip(props: StatusChipProps): React.ReactElement;
export interface AIBadgeProps { checkedBy?: string; children?: React.ReactNode }
export declare function AIBadge(props: AIBadgeProps): React.ReactElement;
export interface CardProps { title?: string; className?: string; style?: React.CSSProperties; children?: React.ReactNode }
export declare function Card(props: CardProps): React.ReactElement;
export interface NextStepCardProps { title: string; meta?: string; actionLabel?: string; href?: string; onAction?: () => void }
export declare function NextStepCard(props: NextStepCardProps): React.ReactElement;
export interface StatTileProps { label: string; value: string; note?: string; trend?: 'good' | 'warn' | 'bad' }
export declare function StatTile(props: StatTileProps): React.ReactElement;
export interface NavItemProps { label: string; icon?: 'home' | 'book' | 'task' | 'chart' | 'card' | 'help' | 'check' | 'ai'; href?: string; current?: boolean; badge?: number }
export declare function NavItem(props: NavItemProps): React.ReactElement;
export interface TextFieldProps { label: string; hint?: string; error?: string; type?: string; defaultValue?: string; placeholder?: string; id?: string; onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void }
export declare function TextField(props: TextFieldProps): React.ReactElement;
export interface SegmentedControlProps { label: string; options: string[]; value?: string; onChange?: (value: string) => void }
export declare function SegmentedControl(props: SegmentedControlProps): React.ReactElement;
export interface DataTableColumn { key: string; label: string; width?: string; align?: 'left' | 'right'; render?: (row: any) => React.ReactNode }
export interface DataTableProps { columns: DataTableColumn[]; rows: Record<string, any>[]; caption?: string }
export declare function DataTable(props: DataTableProps): React.ReactElement;
export interface ProgressBarProps { value: number; label?: string; valueText?: string; tone?: 'default' | 'good' | 'warn' }
export declare function ProgressBar(props: ProgressBarProps): React.ReactElement;
export interface StepperProps { steps: string[]; current: number; label?: string }
export declare function Stepper(props: StepperProps): React.ReactElement;
export interface BannerProps { tone?: 'info' | 'warning' | 'danger' | 'success'; title?: string; children: React.ReactNode }
export declare function Banner(props: BannerProps): React.ReactElement;
export interface EmptyStateProps { title: string; text?: string; icon?: string; actionLabel?: string; href?: string; onAction?: () => void }
export declare function EmptyState(props: EmptyStateProps): React.ReactElement;
export interface AvatarProps { initials: string; name: string; size?: number; ai?: boolean }
export declare function Avatar(props: AvatarProps): React.ReactElement;
export interface WhiteboardNodeProps { kind?: 'input' | 'process' | 'result'; sub?: string; children: React.ReactNode }
export declare function WhiteboardNode(props: WhiteboardNodeProps): React.ReactElement;
declare global { interface Window { IVU: { Button: typeof Button; StatusChip: typeof StatusChip; AIBadge: typeof AIBadge; Card: typeof Card; NextStepCard: typeof NextStepCard; StatTile: typeof StatTile; NavItem: typeof NavItem; TextField: typeof TextField; SegmentedControl: typeof SegmentedControl; DataTable: typeof DataTable; ProgressBar: typeof ProgressBar; Stepper: typeof Stepper; Banner: typeof Banner; EmptyState: typeof EmptyState; Avatar: typeof Avatar; WhiteboardNode: typeof WhiteboardNode } } }
