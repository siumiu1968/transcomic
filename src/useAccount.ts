import { useEffect, useState } from 'react'
import { AulamaID, type AulamaUser } from './aulama-id'
import { clearAccount } from './api'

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
        clearAccount()
        location.replace('/translate/')
        return
      }
      const key=(value:AulamaUser)=>value.uid||value.account_id||value.email?.trim().toLowerCase()
      if (previous && (membership()?.sameAccount(previous,me) === false || key(previous)!==key(me))) {
        clearAccount()
        location.replace('/transcomic/')
        return
      }
      previous = me
      setUser(me)
    })
  },[])
  return user
}
