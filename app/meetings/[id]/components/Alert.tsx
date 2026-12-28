"use client";

import { APPOINTMENTS_HREF } from "./booking-links";
import { roomButton, RoomPage } from "./ui";

interface AlertProps {
  title: string;
  description?: string;
}

const Alert = ({ title, description }: AlertProps) => (
  <RoomPage
    title={title}
    actions={
      <a href={APPOINTMENTS_HREF} className={roomButton("main")}>
        Back to your appointments
      </a>
    }
  >
    {description && <p>{description}</p>}
  </RoomPage>
);

export default Alert;
