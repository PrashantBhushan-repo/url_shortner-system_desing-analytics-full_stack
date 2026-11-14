import { useState } from 'react';

function AvatarPhoto({ source, initial }) {
  const [failed, setFailed] = useState(false);
  return failed ? initial : <img className="account-avatar-photo" src={source} alt="" width={34} height={34} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export default function AccountAvatar({ user }) {
  const initial = user?.name?.trim().slice(0, 1).toUpperCase() || 'P';
  const source = typeof user?.profileImage === 'string' ? user.profileImage.trim() : '';
  return source ? <AvatarPhoto key={`${user?.id || ''}:${source}`} source={source} initial={initial} /> : initial;
}
