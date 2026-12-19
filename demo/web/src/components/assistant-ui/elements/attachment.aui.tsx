"use client";

import { AttachmentPrimitive, ComposerPrimitive } from "@assistant-ui/react";
import type { FC, KeyboardEvent, ReactElement } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import * as Shared from "./attachment.shared";

const primitives = {
	Tooltip,
	TooltipProvider,
	TooltipContent,
	Dialog,
	DialogContent,
	DialogTitle,
	Avatar,
	AvatarImage,
	AvatarFallback,
	previewKeys: {
		onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
			if (e.key === "Enter") {
				e.preventDefault();
				e.currentTarget.click();
			} else if (e.key === " ") e.preventDefault();
		},
		onKeyUp(e: KeyboardEvent<HTMLDivElement>) {
			if (e.key === " ") e.currentTarget.click();
		},
	},
	renderDialogTrigger: (child: ReactElement) => (
		<DialogTrigger className="aui-attachment-preview-trigger cursor-zoom-in" asChild>
			{child}
		</DialogTrigger>
	),
	renderTooltipTrigger: (child: ReactElement) => <TooltipTrigger asChild>{child}</TooltipTrigger>,
	renderRemove: (child: ReactElement) => <AttachmentPrimitive.Remove asChild>{child}</AttachmentPrimitive.Remove>,
};

export const UserMessageAttachments: FC = () => <Shared.UserMessageAttachments primitives={primitives} />;
export const ComposerAttachments: FC = () => <Shared.ComposerAttachments primitives={primitives} />;
export const ComposerAddAttachment: FC = () => (
	<ComposerPrimitive.AddAttachment asChild>{Shared.addAttachmentButton()}</ComposerPrimitive.AddAttachment>
);
