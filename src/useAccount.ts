import { useEffect, useState } from 'react'
import { AulamaID, type AulamaUser } from './aulama-id'

interface MemberWindow extends Window {
  AulamaMembership?: {
    planOf: (user:AulamaUser) => string
    label: (user:AulamaUser) => string
    sameAccount: (a:AulamaUser,b:AulamaUser) => boolean
  }
}
export const membership = () => (window as MemberWindow).AulamaMembership

export function useAccount() {
  const [user,setUser] = useState<AulamaUser>()
  useEffect(() => {
    let previous: AulamaUser | undefined
    return AulamaID.watch(me => {
      if (me.role !== 'super_admin' && !me.is_super_admin) {
        document.documentElement.style.visibility = 'hidden'
        location.replace('/translate/')
        return
      }
      const key=(value:AulamaUser)=>value.uid||value.account_id||value.email?.trim().toLowerCase()
      if (previous && (membership()?.sameAccount(previous,me) === false || key(previous)!==key(me))) {
        document.documentElement.style.visibility = 'hidden'
        location.reload()
        return
      }
      previous = me
      setUser(me)
    })
  },[])
  return user
}
